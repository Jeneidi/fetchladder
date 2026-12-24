/**
 * Cache mechanics. The routing behaviour it drives is covered in router.test.ts.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { SiteCache, siteKey } from "../src/cache.js";

let cache: SiteCache;

beforeEach(() => {
  cache = new SiteCache(join(mkdtempSync(join(tmpdir(), "fetchladder-cache-")), "sites.json"));
});

test("the cache ships empty", () => {
  assert.equal(cache.count(), 0);
  assert.equal(cache.get("https://example.com/a"), undefined);
});

test("sites are keyed per host, with www ignored", () => {
  assert.equal(siteKey("https://www.metacareers.com/jobs"), "metacareers.com");
  assert.equal(siteKey("https://metacareers.com/jobs?x=1"), "metacareers.com");
  assert.equal(siteKey("https://JOBS.Apple.com/en-us/search"), "jobs.apple.com");
  assert.notEqual(siteKey("https://a.example.com/"), siteKey("https://b.example.com/"));
});

test("a success is remembered per host, not per URL", () => {
  cache.recordSuccess("https://example.com/page-one", "http", 1_000);
  cache.recordSuccess("https://example.com/page-two", "http", 3_000);
  assert.equal(cache.count(), 1);
  assert.equal(cache.get("https://example.com/anything")?.confirmed, 2);
});

test("median_bytes tracks recent sizes and powers the shrinkage signal", () => {
  for (const n of [100, 200, 300, 400, 500]) cache.recordSuccess("https://example.com/", "http", n);
  const entry = cache.get("https://example.com/");
  assert.equal(entry?.median_bytes, 300);
  assert.equal(entry?.recent_bytes.length, 5, "a bounded window, not unbounded growth");
});

test("size history survives other paths and engine changes", () => {
  const url = "https://example.com/jobs";
  cache.recordSuccess(url, "http", 100);
  cache.recordSuccess(url + "/about", "http", 10);
  cache.recordSuccess(url, "chromium", 5_000);
  assert.deepEqual(cache.get(url)?.recent_bytes, [5_000]);
  cache.recordSuccess(url + "?page=2", "http", 200);
  assert.deepEqual(cache.get(url)?.recent_bytes, [100, 200]);
});

test("switching engines restarts the confirmation count and records the reason", () => {
  cache.recordSuccess("https://example.com/", "http", 1_000);
  cache.recordSuccess("https://example.com/", "chromium", 9_000, "js_shell");
  const entry = cache.get("https://example.com/");
  assert.equal(entry?.engine, "chromium");
  assert.equal(entry?.reason, "js_shell");
  assert.equal(entry?.confirmed, 1);
});

test("one failure is tolerated, two deletes the entry", () => {
  cache.recordSuccess("https://example.com/", "chromium", 9_000, "blocked");
  cache.recordFailure("https://example.com/");
  assert.equal(cache.get("https://example.com/")?.failed, 1);
  cache.recordFailure("https://example.com/");
  assert.equal(cache.get("https://example.com/"), undefined);
  assert.equal(cache.count(), 0);
});

test("a corrupt cache file reads as an empty cache rather than throwing", () => {
  const url = "https://example.com/";
  for (const contents of [
    '{"version":1,"sites":',
    '{"version":1,"sites":[]}',
    '{"version":1,"sites":{"example.com":{"recent_bytes":5}}}',
  ]) {
    writeFileSync(cache.path, contents);
    const broken = new SiteCache(cache.path);
    assert.deepEqual(broken.read(), { version: 1, sites: {} });
    broken.recordSuccess(url, "http", 10);
    assert.equal(new SiteCache(cache.path).get(url)?.median_bytes, 10);
  }
});
