/** Tier 0. Plain HTTP over the global fetch, with the redirect chain kept. */

import { checkDomain, DomainNotAllowedError } from "./errors.js";
import type { Probe } from "./signals.js";

/**
 * A current, ordinary desktop Chrome UA. It is fixed and it never rotates:
 * this identifies the client honestly as a browser-class fetcher rather than
 * pretending to be a different one on every request.
 */
export const DEFAULT_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

/** Product token used when matching robots.txt groups. */
export const PRODUCT_TOKEN = "fetchladder";

export interface HttpOptions {
  userAgent?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  maxRedirects?: number;
  allowDomains?: string[];
}

export async function httpProbe(url: string, opts: HttpOptions = {}): Promise<Probe> {
  const timeoutMs = opts.timeoutMs ?? 20_000;
  const maxRedirects = opts.maxRedirects ?? 10;
  const chain: string[] = [url];
  let current = url;

  try {
    for (let hop = 0; hop <= maxRedirects; hop++) {
      if (opts.allowDomains) checkDomain(new URL(current), opts.allowDomains);
      const res = await fetch(current, {
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT,
          accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "accept-language": "en-US,en;q=0.9",
          ...opts.headers,
        },
      });

      const location = res.headers.get("location");
      if (res.status >= 300 && res.status < 400 && location) {
        await res.body?.cancel();
        if (hop === maxRedirects) {
          return {
            url: current,
            status: res.status,
            html: "",
            bytes: 0,
            redirects: chain,
            error: `too many redirects (${maxRedirects})`,
          };
        }
        current = new URL(location, current).toString();
        chain.push(current);
        continue;
      }

      const html = await res.text();
      return {
        url: res.url || current,
        status: res.status,
        html,
        bytes: Buffer.byteLength(html),
        contentType: res.headers.get("content-type") ?? undefined,
        redirects: chain,
        retryAfter: res.headers.get("retry-after") ?? undefined,
      };
    }
    /* c8 ignore next */
    throw new Error("unreachable");
  } catch (err) {
    if (err instanceof DomainNotAllowedError) throw err;
    return {
      url: current,
      status: 0,
      html: "",
      bytes: 0,
      redirects: chain,
      error: err instanceof Error ? `${err.name}: ${err.message}` : String(err),
    };
  }
}

/**
 * Per-domain pacing. One request per second per host by default, so a scoped
 * agent cannot turn into a load generator by accident.
 *
 * ponytail: an in-process Map. Two processes will not coordinate, which is the
 * known ceiling. A lock file is the upgrade path if that ever matters.
 */
const nextAllowed = new Map<string, number>();

export async function pace(host: string, minIntervalMs = 1_000): Promise<void> {
  if (minIntervalMs <= 0) return;
  const now = Date.now();
  const earliest = nextAllowed.get(host) ?? 0;
  const waitMs = Math.max(0, earliest - now);
  // Reserve the slot before awaiting, so concurrent callers queue rather than race.
  nextAllowed.set(host, Math.max(now, earliest) + minIntervalMs);
  if (waitMs > 0) await new Promise((r) => setTimeout(r, waitMs));
}

/** Honour a Retry-After header by pushing this host's next allowed time out. */
export function noteRetryAfter(host: string, retryAfter: string | undefined): void {
  if (!retryAfter) return;
  const seconds = /^\d+$/.test(retryAfter.trim())
    ? Number(retryAfter.trim())
    : (Date.parse(retryAfter) - Date.now()) / 1000;
  if (!Number.isFinite(seconds) || seconds <= 0) return;
  const until = Date.now() + Math.min(seconds, 300) * 1000;
  nextAllowed.set(host, Math.max(nextAllowed.get(host) ?? 0, until));
}

/** Test seam: forget all pacing state. */
export function resetPacing(): void {
  nextAllowed.clear();
}
