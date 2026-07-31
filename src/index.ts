/**
 * fetchladder: start at the cheapest engine, detect when it lied, climb once.
 *
 *   import { fetch as ladderFetch, open, doctor } from "fetchladder";
 */

export { ladderFetch, ladderFetch as fetch, open, sessionProfileDir } from "./router.js";
export type { FetchOptions, OpenOptions, PageResult } from "./router.js";
export {
  BrowserUnavailableError,
  DomainNotAllowedError,
  FetchladderError,
  NoResultError,
  RobotsDisallowedError,
} from "./router.js";

export { detect, evaluateExpectation, BLOCK_STATUSES, TERMINAL_STATUSES } from "./signals.js";
export type { DetectOptions, Expectation, Probe, Signal, SignalName } from "./signals.js";

export { doctor, formatDoctor, version } from "./doctor.js";
export type { BackendReport, DoctorReport } from "./doctor.js";

export { SiteCache, cachePath, siteKey, stateDir, STALE_AFTER_MS } from "./cache.js";
export type { CacheFile, Engine, SiteEntry } from "./cache.js";

export { Session } from "./cdp/page.js";
export type { GotoOptions, SessionOptions, WaitForOptions } from "./cdp/page.js";
export { findChrome, chromeVersion } from "./cdp/launch.js";
export type { ChromeInfo } from "./cdp/launch.js";

export { httpProbe, DEFAULT_USER_AGENT, PRODUCT_TOKEN } from "./http.js";
export { robotsAllows, parseRobots, robotsAllowsPath } from "./robots.js";
export { bodyText, links } from "./html.js";
