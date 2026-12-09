import "./scratch-state.fixtures.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { DEPENDENCY_NOTICE_AFTER_MS, type WaitCause, type WaitingEngine } from "../shared/dependency-wait.js";
import { DependencyUnavailableError, responseWaitCause, transportWaitCause } from "./dependency-unavailable.js";
import { type AskResult, DependencyWait, type Waiter } from "./dependency-wait.js";

const MINUTE_MS = 60_000;

function coded(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

function away(cause: WaitCause = "refused"): DependencyUnavailableError {
  return new DependencyUnavailableError(`connect ${cause}`, { dependency: "whisper", waitCause: cause });
}

/** A dependency whose answer the test sets, and the minutes at which it was asked. */
function fakeDependency(t: TestContext) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  const state = { reply: { answered: false, cause: "refused", error: "connect ECONNREFUSED" } as AskResult };
  const askedAt: number[] = [];
  const wait = new DependencyWait("whisper", async () => {
    askedAt.push(Date.now() / MINUTE_MS);
    return state.reply;
  });
  return { wait, state, askedAt };
}

function waiter(engine: WaitingEngine, work = { left: true }) {
  const resumed: number[] = [];
  const value: Waiter = { engine, hasWork: () => work.left, resume: () => resumed.push(Date.now() / MINUTE_MS) };
  return { value, resumed, work };
}

async function advanceMinutes(t: TestContext, minutes: number) {
  for (let i = 0; i < minutes; i++) {
    t.mock.timers.tick(MINUTE_MS);
    for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
  }
}

test("transport failures read as a wait with their cause, and other errors as the work's own", () => {
  assert.equal(transportWaitCause(new TypeError("fetch failed", { cause: coded("ECONNREFUSED") })), "refused");
  assert.equal(transportWaitCause(new Error("x", { cause: coded("ENOTFOUND") })), "dns");
  assert.equal(transportWaitCause(new Error("x", { cause: coded("EAI_AGAIN") })), "dns");
  assert.equal(transportWaitCause(new Error("x", { cause: coded("EHOSTUNREACH") })), "unreachable");
  assert.equal(transportWaitCause(new Error("x", { cause: coded("UND_ERR_CONNECT_TIMEOUT") })), "timeout");
  assert.equal(transportWaitCause(new Error("x", { cause: coded("CERT_HAS_EXPIRED") })), "tls");
  assert.equal(transportWaitCause(new Error("x", { cause: coded("DEPTH_ZERO_SELF_SIGNED_CERT") })), "tls");
  assert.equal(transportWaitCause(new Error("x", { cause: coded("ERR_SSL_WRONG_VERSION_NUMBER") })), "tls");
  assert.equal(transportWaitCause(new Error("x", { cause: coded("ECONNRESET") })), "lost");
  // A backend that falls over while a file still uploads to it breaks the write.
  assert.equal(transportWaitCause(new TypeError("fetch failed", { cause: coded("EPIPE") })), "lost");
  assert.equal(transportWaitCause(new Error("Unsupported transcription language: xx")), null);
  assert.equal(transportWaitCause(coded("ENOENT")), null);
});

test("a gateway error with no body of the dependency's own, or a refused token, reads as a wait; any other answer is the work's", () => {
  assert.equal(responseWaitCause(502, false), "proxy");
  assert.equal(responseWaitCause(503, false), "proxy");
  assert.equal(responseWaitCause(504, false), "proxy");
  assert.equal(responseWaitCause(503, true), null);
  assert.equal(responseWaitCause(500, false), null);
  assert.equal(responseWaitCause(401, true), "auth");
  assert.equal(responseWaitCause(403, false), "auth");
  assert.equal(responseWaitCause(400, true), null);
  assert.equal(responseWaitCause(404, false), null);
});

test("waiting work is asked for after 1, 2 and 5 minutes, then every 10, and resumes once the dependency answers", async (t) => {
  const { wait, state, askedAt } = fakeDependency(t);
  const work = waiter("transcription");
  wait.enter(work.value, away());
  assert.equal(wait.status()?.nextTryAt, MINUTE_MS);
  await advanceMinutes(t, 28);
  assert.deepEqual(askedAt, [1, 3, 8, 18, 28]);
  assert.deepEqual(work.resumed, []);
  state.reply = { answered: true };
  await advanceMinutes(t, 10);
  assert.deepEqual(work.resumed, [38]);
  assert.equal(wait.status(), null);
});

test("every engine waiting for the dependency resumes on one answer, and the status names them all", async (t) => {
  const { wait, state } = fakeDependency(t);
  const transcription = waiter("transcription");
  const youtube = waiter("youtube");
  wait.enter(transcription.value, away());
  wait.enter(youtube.value, away("timeout"));
  assert.deepEqual(wait.status()?.engines, ["transcription", "youtube"]);
  assert.equal(wait.status()?.cause, "refused", "only the wait's own asks change its cause");
  state.reply = { answered: true };
  await advanceMinutes(t, 1);
  assert.deepEqual([transcription.resumed, youtube.resumed], [[1], [1]]);
});

test("the wait ends without a resume once its last engine leaves or has no work left", async (t) => {
  const { wait, askedAt } = fakeDependency(t);
  const translation = waiter("translation");
  const convert = waiter("convert");
  wait.enter(translation.value, away());
  wait.enter(convert.value, away());
  wait.leave("translation");
  assert.equal(wait.isWaiting(), true);
  convert.work.left = false;
  await advanceMinutes(t, 2);
  assert.equal(wait.isWaiting(), false);
  assert.deepEqual(askedAt, [], "a wait with no work left does not ask");
  assert.deepEqual(convert.resumed, []);
});

test("a cause that lasts 30 minutes notifies once, however long the wait goes on", async (t) => {
  const { wait } = fakeDependency(t);
  wait.enter(waiter("transcription").value, away());
  await advanceMinutes(t, 18);
  assert.equal(wait.status()?.noticeAt, null);
  await advanceMinutes(t, 20);
  const noticeAt = wait.status()?.noticeAt;
  assert.equal(noticeAt, 38 * MINUTE_MS, "the first ask past 30 minutes notifies");
  assert.ok(noticeAt !== null && noticeAt !== undefined && noticeAt >= DEPENDENCY_NOTICE_AFTER_MS);
  await advanceMinutes(t, 240);
  assert.equal(wait.status()?.noticeAt, noticeAt, "no second notice");
});

test("an outage whose cause changes notifies once it has lasted 30 minutes, and shows the latest cause", async (t) => {
  const { wait, state } = fakeDependency(t);
  wait.enter(waiter("transcription").value, away());
  await advanceMinutes(t, 18);
  state.reply = { answered: false, cause: "tls", error: "certificate has expired" };
  await advanceMinutes(t, 10);
  assert.deepEqual([wait.status()?.cause, wait.status()?.lastError], ["tls", "certificate has expired"]);
  assert.equal(wait.status()?.noticeAt, null, "28 minutes are not 30");
  state.reply = { answered: false, cause: "refused", error: "connect ECONNREFUSED" };
  await advanceMinutes(t, 10);
  assert.equal(wait.status()?.noticeAt, 38 * MINUTE_MS, "the first ask past 30 minutes of the outage notifies");
  assert.equal(wait.status()?.cause, "refused");
});

test("an outage whose cause alternates at every ask still notifies, once", async (t) => {
  const { wait, state, askedAt } = fakeDependency(t);
  wait.enter(waiter("transcription").value, away("unreachable"));
  for (let minute = 0; minute < 180; minute += 1) {
    state.reply = { answered: false, cause: askedAt.length % 2 === 0 ? "timeout" : "unreachable", error: "x" };
    await advanceMinutes(t, 1);
  }
  assert.equal(wait.status()?.noticeAt, 38 * MINUTE_MS);
});

test("a dependency that goes away again right after it answered continues the backoff and the notice clock", async (t) => {
  const { wait, state, askedAt } = fakeDependency(t);
  const work = waiter("transcription");
  wait.enter(work.value, away());
  await advanceMinutes(t, 3);
  state.reply = { answered: true };
  await advanceMinutes(t, 5);
  assert.deepEqual(work.resumed, [8]);
  state.reply = { answered: false, cause: "refused", error: "connect ECONNREFUSED" };
  wait.enter(work.value, away());
  assert.equal(wait.status()?.since, 0, "the outage that began at minute 0 goes on");
  assert.equal(wait.status()?.nextTryAt, 18 * MINUTE_MS, "the fourth delay follows the third");
  await advanceMinutes(t, 10);
  assert.deepEqual(askedAt, [1, 3, 8, 18]);
});

test("a start during the wait asks at once", async (t) => {
  const { wait, state } = fakeDependency(t);
  const work = waiter("convert");
  wait.enter(work.value, away());
  state.reply = { answered: true };
  wait.askNow();
  await advanceMinutes(t, 0);
  for (let turn = 0; turn < 5; turn++) await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(work.resumed, [0]);
});

test("a start during the wait asks at once and leaves the backoff where it was", async (t) => {
  const { wait, askedAt } = fakeDependency(t);
  wait.enter(waiter("translation").value, away());
  for (let i = 0; i < 3; i++) await wait.askNow();
  assert.deepEqual(askedAt, [0, 0, 0]);
  assert.equal(wait.status()?.nextTryAt, 1 * MINUTE_MS, "the first delay still applies");
  await advanceMinutes(t, 3);
  assert.deepEqual(askedAt, [0, 0, 0, 1, 3], "the timed asks keep their 1 and 2 minute delays");
});

test("a dependency that answers every ask but fails the work each time still notifies once its outage lasts 30 minutes", async (t) => {
  const { wait, state } = fakeDependency(t);
  const work = waiter("transcription");
  state.reply = { answered: true };
  let noticeAt: number | null | undefined = null;
  for (let minute = 0; minute < 40 && !noticeAt; minute += 1) {
    if (!wait.isWaiting()) wait.enter(work.value, away("auth"));
    noticeAt = wait.status()?.noticeAt;
    await advanceMinutes(t, 1);
  }
  assert.ok(noticeAt, "the notice came");
  assert.ok(noticeAt >= DEPENDENCY_NOTICE_AFTER_MS, "not before 30 minutes");
});

test("a waiter whose resume throws does not keep the others from resuming", async (t) => {
  const { wait, state } = fakeDependency(t);
  const broken: Waiter = {
    engine: "convert",
    hasWork: () => true,
    resume: () => {
      throw new Error("boom");
    },
  };
  const work = waiter("translation");
  wait.enter(broken, away());
  wait.join(work.value);
  state.reply = { answered: true };
  await advanceMinutes(t, 1);
  assert.deepEqual(work.resumed, [1]);
});

test("a backend that answers every ask but stays busy never gets the cannot-be-reached notice", async (t) => {
  const { wait, state } = fakeDependency(t);
  const work = waiter("transcription");
  state.reply = { answered: true };
  for (let minute = 0; minute < 240; minute += 1) {
    if (!wait.isWaiting()) wait.enter(work.value, away("busy"));
    assert.equal(wait.status()?.noticeAt ?? null, null, `no notice at minute ${minute}`);
    await advanceMinutes(t, 1);
  }
});
