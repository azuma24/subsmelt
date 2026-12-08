import { isIP } from "node:net";
import type { NextFunction, Request, Response } from "express";

/**
 * Rejects state-changing requests that another website fired from the user's
 * browser.
 *
 * The API has no login: it trusts whoever can reach it on the LAN. CORS stops a
 * foreign page from reading responses, but not from sending a "simple" request
 * (a bodyless POST with mode: "no-cors"), and endpoints like /api/jobs/force-all
 * act on those alone, re-translating the whole library on cloud credit.
 *
 * Browsers say where a request came from. Sec-Fetch-Site is the most direct
 * answer and is trusted when present: only "same-origin" (the bundled UI) and
 * "none" (typed by the user) pass. Older browsers send only Origin, which must
 * then name the host the request was sent to. Requests without these headers
 * are treated as non-browser clients such as curl, scripts, and healthchecks.
 *
 * Host checks are a separate ingress guard.
 */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
const TRUSTED_FETCH_SITES = new Set(["same-origin", "none"]);

function originHost(origin: string): string | null {
  try {
    return new URL(origin).host.toLowerCase();
  } catch {
    return null;
  }
}

function firstHeader(value: string | string[] | undefined): string {
  return (Array.isArray(value) ? value[0] : (value ?? "")).split(",")[0].trim().toLowerCase();
}

export function isCrossSiteRequest(req: Pick<Request, "method" | "headers">, checkSafeMethod = false): boolean {
  if (!checkSafeMethod && SAFE_METHODS.has(req.method.toUpperCase())) return false;
  const fetchSite = firstHeader(req.headers["sec-fetch-site"]);
  if (fetchSite) return !TRUSTED_FETCH_SITES.has(fetchSite);
  const origin = firstHeader(req.headers.origin) || (checkSafeMethod ? firstHeader(req.headers.referer) : "");
  if (!origin) return false;
  const host = originHost(origin);
  if (!host) return true;
  // A reverse proxy that rewrites Host keeps the browser's in X-Forwarded-Host.
  return host !== firstHeader(req.headers.host) && host !== firstHeader(req.headers["x-forwarded-host"]);
}

export function crossSiteGuard(req: Request, res: Response, next: NextFunction): void {
  if (isCrossSiteRequest(req)) rejectCrossSiteRequest(res);
  else next();
}

/** Model discovery also sends an outbound request when called with GET or HEAD. */
export function outboundRequestGuard(req: Request, res: Response, next: NextFunction): void {
  if (isCrossSiteRequest(req, true)) {
    rejectCrossSiteRequest(res);
    return;
  }
  const fetchSite = firstHeader(req.headers["sec-fetch-site"]);
  const fromApp =
    fetchSite === "same-origin" ||
    (!fetchSite && (firstHeader(req.headers.origin) || firstHeader(req.headers.referer)));
  // On HTTP LAN addresses browsers can omit fetch metadata, and a foreign
  // page can suppress its referrer. Require an explicit client header in that case.
  if (fromApp || firstHeader(req.headers["x-subsmelt-client"]) === "cli") {
    next();
  } else {
    res.status(403).json({ error: "Legacy model discovery requires a same-origin request or X-SubSmelt-Client: cli" });
  }
}

function rejectCrossSiteRequest(res: Response): void {
  res
    .status(403)
    .json({ error: "Cross-site request blocked: change settings and start work from the SubSmelt page itself" });
}

const DEFAULT_HOSTS_ERROR =
  "Host not allowed. SubSmelt answers only to IP addresses and localhost unless SUBSMELT_ALLOWED_HOSTS is set. To open it by name, set SUBSMELT_ALLOWED_HOSTS to every host:port you use, IP addresses included, for example SUBSMELT_ALLOWED_HOSTS=subs.home.lan:3000,192.168.1.10:3000";

/** A DNS name can be rebound to this server by a page the user opens; an IP literal or localhost cannot. */
function isAddressHost(authority: string): boolean {
  const hostname = authority.startsWith("[")
    ? authority.slice(1, authority.indexOf("]"))
    : authority.replace(/:[0-9]+$/, "");
  return hostname === "localhost" || isIP(hostname) !== 0;
}

/** Ingress control. Host is checked on every request, not forwarded headers:
 * a reverse proxy must preserve the public Host and block direct access. */
export function createIngressGuard(env: NodeJS.ProcessEnv) {
  for (const name of ["SUBSMELT_BASIC_USER", "SUBSMELT_BASIC_PASSWORD"])
    if (env[name] !== undefined)
      throw new Error(
        `${name} is no longer supported: built-in Basic authentication was removed in 1.0. Remove it, and put an authenticating reverse proxy in front of SubSmelt if it needs a login.`,
      );
  const rawHosts = env.SUBSMELT_ALLOWED_HOSTS;
  const hosts = rawHosts === undefined ? null : rawHosts.split(",").map((h) => h.trim().toLowerCase());
  if (hosts?.some((h) => !h || !validAuthority(h))) {
    throw new Error("SUBSMELT_ALLOWED_HOSTS must be a comma-separated list of hostnames or IPs with optional ports");
  }
  return (req: Request, res: Response, next: NextFunction): void => {
    const host = req.headers.host?.toLowerCase();
    if (!host || !validAuthority(host) || !(hosts ? hosts.includes(host) : isAddressHost(host))) {
      res.status(403).json({ error: hosts ? "Host not allowed" : DEFAULT_HOSTS_ERROR });
      return;
    }
    next();
  };
}

function validAuthority(value: string): boolean {
  if (!/^(?:[a-z0-9.-]+|\[[0-9a-f:.]+\])(?::[0-9]{1,5})?$/.test(value)) return false;
  try {
    const url = new URL(`http://${value}`);
    if (value.startsWith("[")) return !!url.hostname;
    const hostname = value.split(":")[0].replace(/\.$/, "");
    return (
      hostname.length <= 253 &&
      hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))
    );
  } catch {
    return false;
  }
}
