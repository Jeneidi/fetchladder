/** Live measurements, separate from the offline test suite. Run after npm run build. */
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ladderFetch, NoResultError, type FetchOptions } from "../src/router.js";

const apple = "https://jobs.apple.com/en-us/search?sort=newest";
const meta = "https://www.metacareers.com/jobs";
const appleJobs = /\/en-us\/details\//;
const metaJobs = /\/profile\/job_details\/\d+/;
const cache = join(tmpdir(), `fetchladder-${crypto.randomUUID()}.json`);
process.env["FETCHLADDER_CACHE"] = cache;

async function measure(url: string, options: FetchOptions) {
  const page = await ladderFetch(url, { settleMs: 8_000, ...options });
  const { status, engine, escalated, fromCache, signals, bytes, ms } = page;
  const pattern = url === apple ? appleJobs : metaJobs;
  const jobLinks = page.links.filter((link) => pattern.test(link)).length;
  return {
    url, finalUrl: page.url, status, engine, escalated, fromCache, signals, bytes,
    textChars: page.text.length, links: page.links.length, jobLinks, ms,
  };
}

async function visit(cacheEnabled: boolean, learned: boolean) {
  const result = await measure(meta, {
    cache: cacheEnabled, expect: { minText: 1_000, matching: metaJobs },
  });
  assert.equal(result.status, 200);
  assert.equal(result.engine, "chromium");
  assert.equal(result.fromCache, learned);
  assert.equal(result.escalated, !learned);
  assert.ok(result.jobLinks > 0, "expected Meta job links");
  return result;
}

const started = new Date().toISOString();
try {
  const listing = await measure(apple, { cache: false, expect: { minLinks: 10, matching: appleJobs } });
  assert.equal(listing.engine, "http");
  assert.equal(listing.status, 200);
  const plain = await measure(meta, { cache: false, browser: "never" });
  assert.equal(plain.status, 400);
  const warmup = await visit(true, false);
  const runs = [];
  for (let pair = 1; pair <= 5; pair++) {
    for (const cached of pair % 2 ? [false, true] : [true, false]) {
      try {
        runs.push({ pair, ...await visit(cached, cached) });
      } catch (err) {
        const page = err instanceof NoResultError ? err.result : undefined;
        runs.push({ pair, cached, error: String(err), status: page?.status, ms: page?.ms });
        process.exitCode = 1;
      }
    }
  }
  console.log(JSON.stringify({ started, node: process.version, platform: process.platform, listing, plain, warmup, runs }, null, 2));
} finally {
  rmSync(cache, { force: true });
}
