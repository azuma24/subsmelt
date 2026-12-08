import test from "node:test";
import assert from "node:assert/strict";
import { renderPage } from "../../../test-render";
import { ReviewPassField } from "./ReviewPassField";

const ignore = () => {};

const chosen = (html: string) =>
  Array.from(html.matchAll(/<input type="radio"[^>]*>/g), ([input]) => input)
    .filter((input) => input.includes('checked=""'))
    .map((input) => /value="([^"]+)"/.exec(input)?.[1]);

test("Translation review is one labelled choice of Off, Flag and Flag and fix, described by what it costs", () => {
  const page = renderPage(<ReviewPassField settings={{ review_pass: "off" }} updateAndSave={ignore} />);
  const group = /<div role="radiogroup" aria-labelledby="([^"]+)" aria-describedby="([^"]+)"/.exec(page.html);
  assert.ok(group, "the choices form one radio group");
  assert.match(page.html, new RegExp(`id="${group[1]}"[^>]*>Translation review<`));
  assert.match(page.html, new RegExp(`id="${group[2]}"[^>]*>After each translation, the LLM reads every source line`));
  assert.match(
    page.text,
    /only those that keep the line's breaks.*one more pass of input tokens per language\. Default off\./,
  );
  assert.match(page.text, /Off Flag Flag and fix$/);
  assert.deepEqual(chosen(page.html), ["off"]);
});

test("the saved mode is the one chosen, and a setting never saved reads as Off", () => {
  assert.deepEqual(
    chosen(renderPage(<ReviewPassField settings={{ review_pass: "fix" }} updateAndSave={ignore} />).html),
    ["fix"],
  );
  assert.deepEqual(chosen(renderPage(<ReviewPassField settings={{}} updateAndSave={ignore} />).html), ["off"]);
});
