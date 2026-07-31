/**
 * The learned-method cache.
 *
 * It ships EMPTY. There is no bundled table, no seed data, no import path from
 * any other tool. Every install learns its own sites from its own traffic, and
 * the file lives outside any repository.
 *
 * The update rules are deliberately dumb. Two failures deletes the entry
 * outright rather than decaying a score, because deleting self-heals after a
 * site migration and a decaying score does not.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { SignalName } from "./signals.js";

export type Engine = "http" | "chromium";

export interface SiteEntry {
  engine: Engine;
  /** Which signal sent this site up the ladder, when one did. */
  reason?: SignalName;
  confirmed: number;
  failed: number;
  /** ISO timestamp of the last confirmed success. */
  last_ok: string;
  /** Typical response size, powers the shrinkage signal. */
  median_bytes: number;
  /** The sizes median_bytes is computed from, newest last. */
  recent_bytes: number[];
}

export interface CacheFile {
  version: 1;
  sites: Record<string, SiteEntry>;
}

/** Entries older than this are ignored on read, so a stale lesson re-probes. */
export const STALE_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

const RECENT_BYTES_KEPT = 5;

export function stateDir(): string {
  const override = process.env["FETCHLADDER_STATE_DIR"];
  if (override) return override;
  if (platform() === "darwin") return join(homedir(), "Library", "Application Support", "fetchladder");
  if (platform() === "win32") {
    return join(process.env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local"), "fetchladder");
  }
  const xdg = process.env["XDG_STATE_HOME"];
  return join(xdg && xdg.trim() ? xdg : join(homedir(), ".local", "state"), "fetchladder");
}

export function cachePath(): string {
  return process.env["FETCHLADDER_CACHE"] ?? join(stateDir(), "sites.json");
}

/**
 * Cache key: the hostname without a leading `www.`.
 *
 * ponytail: not a true registrable domain, because that needs the public
 * suffix list and the list is a dependency. The cost of being wrong is only
 * that `a.example.com` and `b.example.com` learn separately, which is safe in
 * the direction that matters. Add the PSL if cross-subdomain sharing is ever
 * worth a dependency.
 */
export function siteKey(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./i, "").toLowerCase();
  } catch {
    return url.toLowerCase();
  }
}

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2) : (sorted[mid] ?? 0);
}

export class SiteCache {
  readonly path: string;
  private enabled: boolean;

  constructor(path = cachePath(), enabled = process.env["FETCHLADDER_NO_CACHE"] !== "1") {
    this.path = path;
    this.enabled = enabled;
  }

  read(): CacheFile {
    if (!this.enabled) return { version: 1, sites: {} };
    try {
      const parsed = JSON.parse(readFileSync(this.path, "utf8")) as CacheFile;
      if (parsed && typeof parsed === "object" && parsed.sites) return { version: 1, sites: parsed.sites };
    } catch {
      // A missing or corrupt cache is not an error. It is an empty cache.
    }
    return { version: 1, sites: {} };
  }

  private write(data: CacheFile): void {
    if (!this.enabled) return;
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = join(dirname(this.path), `.sites.${process.pid}.tmp`);
      writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
      renameSync(tmp, this.path);
    } catch {
      // Never let a cache write break a fetch.
    }
  }

  /** The entry for this URL's site, or undefined if absent or stale. */
  get(url: string): SiteEntry | undefined {
    const entry = this.read().sites[siteKey(url)];
    if (!entry) return undefined;
    const age = Date.now() - Date.parse(entry.last_ok);
    if (!Number.isFinite(age) || age > STALE_AFTER_MS) return undefined;
    return entry;
  }

  recordSuccess(url: string, engine: Engine, bytes: number, reason?: SignalName): void {
    const data = this.read();
    const key = siteKey(url);
    const prev = data.sites[key];
    const recent = [...(prev?.recent_bytes ?? []), bytes].slice(-RECENT_BYTES_KEPT);
    const entry: SiteEntry = {
      engine,
      confirmed: (prev?.engine === engine ? prev.confirmed : 0) + 1,
      failed: 0,
      last_ok: new Date().toISOString(),
      median_bytes: median(recent),
      recent_bytes: recent,
    };
    if (reason) entry.reason = reason;
    data.sites[key] = entry;
    this.write(data);
  }

  /** Two failures and the lesson is deleted, so the next visit starts at tier 0. */
  recordFailure(url: string): void {
    const data = this.read();
    const key = siteKey(url);
    const prev = data.sites[key];
    if (!prev) return;
    if (prev.failed + 1 >= 2) delete data.sites[key];
    else data.sites[key] = { ...prev, failed: prev.failed + 1 };
    this.write(data);
  }

  count(): number {
    return Object.keys(this.read().sites).length;
  }
}

/** Somewhere writable for a throwaway browser profile. */
export function tempProfileDir(): string {
  return join(tmpdir(), `fetchladder-${process.pid}-${Date.now()}`);
}
