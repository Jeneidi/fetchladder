/**
 * The ladder: try the cheap tier, prove whether it lied, climb exactly once.
 *
 * There is no third rung. If the browser also fails the checks the caller gets
 * a typed error naming the signals, which is more useful than a fourth attempt
 * and cheaper than a retry loop against someone else's server.
 */

import { join } from "node:path";

import { SiteCache, stateDir, type Engine } from "./cache.js";
import { browserProbe, type SessionOptions } from "./cdp/page.js";
import { BrowserUnavailableError, findChrome } from "./cdp/launch.js";
import { Session } from "./cdp/page.js";
import { bodyText, links as extractLinks } from "./html.js";
import { httpProbe, noteRetryAfter, pace } from "./http.js";
import { robotsAllows } from "./robots.js";
import { detect, TERMINAL_STATUSES, type Expectation, type Probe, type Signal } from "./signals.js";

export interface FetchOptions {
  /** What a good answer looks like. Pass one for anything that matters. */
  expect?: Expectation;
  /** "auto" climbs on a signal, "never" refuses to climb, "always" starts at the browser. */
  browser?: "auto" | "never" | "always";
  /** Opt out of robots.txt for this call. A deliberate act, and it is logged. */
  ignoreRobots?: boolean;
  /** Hostnames this call may touch. A scoped agent can be constrained by its operator. */
  allowDomains?: string[];
  /** Minimum gap between requests to the same host. Default 1000ms. */
  minIntervalMs?: number;
  /** Set false to neither read nor write the learned-method cache. */
  cache?: boolean;
  timeoutMs?: number;
  /** How long the browser tier keeps re-reading a page that is still a shell. */
  settleMs?: number;
  userAgent?: string;
  headers?: Record<string, string>;
  /** Set false to watch the browser work. */
  headless?: boolean;
  chromePath?: string;
}

export interface PageResult {
  /** Final URL after redirects. */
  url: string;
  status: number;
  html: string;
  /** Visible text, scripts and tags stripped. */
  text: string;
  /** Every href on the page, in source order. */
  links: string[];
  /** Which tier produced this. Always reported, never inferred by the caller. */
  engine: Engine;
  /** True when the cheap tier lied and the browser had to finish the job. */
  escalated: boolean;
  /** Why it climbed, or what is wrong with a result you asked not to escalate. */
  signals: Signal[];
  bytes: number;
  /** Wall clock for the whole call, including any escalation. */
  ms: number;
  /** True when a learned entry sent this straight to the browser. */
  fromCache: boolean;
}

export class FetchladderError extends Error {
  readonly signals: Signal[];
  /** The page that failed the checks, for callers that want to inspect it. */
  readonly result?: PageResult;
  constructor(message: string, signals: Signal[] = [], result?: PageResult) {
    super(message);
    this.signals = signals;
    if (result) this.result = result;
  }
}

/** Every tier that could run has run, and none of them produced an answer. */
export class NoResultError extends FetchladderError {
  override readonly name = "NoResultError";
}

/** robots.txt disallows this path for this client. */
export class RobotsDisallowedError extends FetchladderError {
  override readonly name = "RobotsDisallowedError";
}

/** The caller supplied an allowlist and this URL is not on it. */
export class DomainNotAllowedError extends FetchladderError {
  override readonly name = "DomainNotAllowedError";
}

export { BrowserUnavailableError };

function toResult(
  probe: Probe,
  engine: Engine,
  escalated: boolean,
  signals: Signal[],
  startedAt: number,
  fromCache: boolean,
): PageResult {
  return {
    url: probe.url,
    status: probe.status,
    html: probe.html,
    text: bodyText(probe.html),
    links: extractLinks(probe.html),
    engine,
    escalated,
    signals,
    bytes: probe.bytes,
    ms: Date.now() - startedAt,
    fromCache,
  };
}

function describe(signals: Signal[]): string {
  return signals.map((s) => `${s.name} (${s.detail})`).join(", ");
}

/** Directory a named session's cookies live in. */
export function sessionProfileDir(name: string): string {
  return join(stateDir(), "sessions", name.replace(/[^a-zA-Z0-9._-]/g, "_"));
}

/**
 * Fetch a page, and escalate to a real browser only on a verifiable signal
 * that the cheap answer was not an answer.
 */
export async function ladderFetch(url: string, opts: FetchOptions = {}): Promise<PageResult> {
  const startedAt = Date.now();
  const target = new URL(url);

  if (opts.allowDomains && !opts.allowDomains.some((d) => target.hostname === d || target.hostname.endsWith(`.${d}`))) {
    throw new DomainNotAllowedError(`${target.hostname} is not in the caller's allowDomains list`);
  }

  if (opts.ignoreRobots) {
    console.warn(`fetchladder: ignoring robots.txt for ${target.origin} because the caller asked for it`);
  } else {
    const robotsOpts = opts.userAgent ? { userAgent: opts.userAgent } : {};
    if (!(await robotsAllows(url, robotsOpts))) {
      throw new RobotsDisallowedError(`robots.txt disallows ${target.pathname} on ${target.origin}`);
    }
  }

  await pace(target.hostname, opts.minIntervalMs ?? 1_000);

  const cache = new SiteCache(undefined, opts.cache !== false);
  const learned = opts.cache === false ? undefined : cache.get(url);
  const detectOpts = {
    ...(opts.expect ? { expect: opts.expect } : {}),
    ...(learned?.median_bytes ? { medianBytes: learned.median_bytes } : {}),
  };

  const browserFound = Boolean(opts.chromePath) || findChrome() !== null;
  const browserOpts: SessionOptions & { expect?: Expectation } = {
    ...(opts.expect ? { expect: opts.expect } : {}),
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.settleMs !== undefined ? { settleMs: opts.settleMs } : {}),
    ...(opts.headless !== undefined ? { headless: opts.headless } : {}),
    ...(opts.chromePath ? { chromePath: opts.chromePath } : {}),
  };

  // A learned site, or an explicit request, starts at the browser. This is
  // where the cache pays: no wasted HTTP probe on a site known to need JS.
  const startAtBrowser = opts.browser === "always" || (learned?.engine === "chromium" && browserFound);
  if (startAtBrowser) {
    const probe = await runBrowser(url, browserOpts);
    const signals = detect(probe, detectOpts);
    if (signals.length === 0) {
      cache.recordSuccess(url, "chromium", probe.bytes, learned?.reason);
      return toResult(probe, "chromium", false, [], startedAt, learned !== undefined);
    }
    cache.recordFailure(url);
    throw new NoResultError(
      `browser tier did not produce an answer for ${url}: ${describe(signals)}`,
      signals,
      toResult(probe, "chromium", false, signals, startedAt, learned !== undefined),
    );
  }

  // Tier 0.
  const httpOpts = {
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.userAgent ? { userAgent: opts.userAgent } : {}),
    ...(opts.headers ? { headers: opts.headers } : {}),
  };
  const cheap = await httpProbe(url, httpOpts);
  noteRetryAfter(target.hostname, cheap.retryAfter);
  const cheapSignals = detect(cheap, detectOpts);

  if (cheapSignals.length === 0) {
    cache.recordSuccess(url, "http", cheap.bytes);
    return toResult(cheap, "http", false, [], startedAt, false);
  }

  // A 404 is a real answer. No browser can turn it into rows.
  if (TERMINAL_STATUSES.has(cheap.status)) {
    throw new NoResultError(
      `${url} returned HTTP ${cheap.status} and no browser can change that: ${describe(cheapSignals)}`,
      cheapSignals,
      toResult(cheap, "http", false, cheapSignals, startedAt, false),
    );
  }

  // The caller opted out of climbing. Hand back the result, labelled with
  // exactly what is wrong with it, rather than pretending it is clean.
  if (opts.browser === "never") {
    return toResult(cheap, "http", false, cheapSignals, startedAt, false);
  }

  if (!browserFound) {
    throw new BrowserUnavailableError(
      `HTTP returned something that is not an answer for ${url} (${describe(cheapSignals)}), ` +
        "and no Chromium-family browser was found to climb to. " +
        "Run `npx fetchladder doctor`, set CHROME_PATH, or pass { browser: \"never\" } to accept the flagged result.",
    );
  }

  // Climb, exactly once.
  const rich = await runBrowser(url, browserOpts);
  const richSignals = detect(rich, detectOpts);
  if (richSignals.length === 0) {
    cache.recordSuccess(url, "chromium", rich.bytes, cheapSignals[0]?.name);
    return toResult(rich, "chromium", true, cheapSignals, startedAt, false);
  }

  if (learned) cache.recordFailure(url);
  throw new NoResultError(
    `neither tier produced an answer for ${url}. HTTP: ${describe(cheapSignals)}. Browser: ${describe(richSignals)}.`,
    richSignals,
    toResult(rich, "chromium", true, richSignals, startedAt, false),
  );
}

type BrowserTier = (url: string, opts: SessionOptions & { expect?: Expectation }) => Promise<Probe>;

let browserTier: BrowserTier = browserProbe;

async function runBrowser(url: string, opts: SessionOptions & { expect?: Expectation }): Promise<Probe> {
  return browserTier(url, opts);
}

/**
 * Internal test seam: swap the browser tier so the escalation loop can be
 * exercised on a machine with no browser. Returns a restore function.
 * Not part of the public contract.
 */
export function setBrowserTier(fn: BrowserTier): () => void {
  const previous = browserTier;
  browserTier = fn;
  return () => {
    browserTier = previous;
  };
}

export interface OpenOptions extends SessionOptions {
  /** Named session. Cookies persist under this name between runs. */
  session?: string;
}

/**
 * The explicit escape hatch: a real browser page you drive yourself.
 *
 * No routing happens here, because "click this button" has exactly one tier
 * that can do it.
 */
export async function open(url: string, opts: OpenOptions = {}): Promise<Session> {
  const startOpts: SessionOptions = { ...opts };
  if (opts.session) startOpts.profileDir = sessionProfileDir(opts.session);
  const session = await Session.start(startOpts);
  try {
    await session.goto(url, opts);
    return session;
  } catch (err) {
    await session.close();
    throw err;
  }
}
