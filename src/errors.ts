import type { PageResult } from "./router.js";
import type { Signal } from "./signals.js";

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

export function checkDomain(url: URL, allowDomains?: string[]): void {
  if (allowDomains && !allowDomains.some((d) => url.hostname === d || url.hostname.endsWith(`.${d}`))) {
    throw new DomainNotAllowedError(`${url.hostname} is not in the caller's allowDomains list`);
  }
}
