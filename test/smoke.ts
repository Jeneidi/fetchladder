/**
 * Live smoke run: `npm run smoke`. Never part of CI, because the internet is
 * not a test fixture. It is the thing that catches real-world drift, and it
 * should be run before a release.
 *
 * It asserts only what is stable: which tier answered, and that the content is
 * real. Asserting a particular row count against someone else's live site
 * would make this fail for reasons that have nothing to do with this library.
 *
 * Two targets, chosen because they behave differently on purpose:
 *   - jobs.apple.com is server-rendered, so tier 0 should answer it outright.
 *   - metacareers.com/jobs returns HTTP 400 to a plain fetch, so the detector
 *     should flag it and the ladder should climb.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { findChrome } from "../src/cdp/launch.js";
import { ladderFetch, NoResultError, type FetchOptions, type PageResult } from "../src/router.js";
import type { Expectation } from "../src/signals.js";

// A throwaway cache, so a smoke run never depends on, or pollutes, real state.
process.env["FETCHLADDER_CACHE"] = join(mkdtempSync(join(tmpdir(), "fetchladder-smoke-")), "sites.json");

interface Target {
  name: string;
  url: string;
  expect: Expectation;
  wants: "http" | "chromium";
  /** A pattern worth counting in the output, when the site has one. */
  interesting?: RegExp;
}

const TARGETS: Target[] = [
  {
    name: "Apple careers, server-rendered: tier 0 should be enough",
    url: "https://jobs.apple.com/en-us/search?sort=newest",
    expect: { minLinks: 10, matching: /\/en-us\/details\// },
    wants: "http",
    interesting: /\/en-us\/details\//,
  },
  {
    name: "Meta careers, HTTP 400 to a plain fetch: must detect and climb",
    url: "https://www.metacareers.com/jobs",
    expect: { minText: 1_000 },
    wants: "chromium",
  },
];

function line(page: PageResult, indent = "      "): void {
  console.log(`${indent}${page.status} ${page.url}`);
  console.log(
    `${indent}engine=${page.engine} escalated=${page.escalated} bytes=${page.bytes} ms=${page.ms}`,
  );
  console.log(`${indent}text=${page.text.length} chars, links=${page.links.length}`);
  for (const s of page.signals) console.log(`${indent}signal: ${s.name}: ${s.detail}`);
}

async function run(t: Target): Promise<boolean> {
  console.log(`--- ${t.name}`);
  const common: FetchOptions = { cache: false, settleMs: 8_000 };

  // What plain HTTP alone produces, and what the detectors make of it.
  try {
    const cheap = await ladderFetch(t.url, { ...common, browser: "never" });
    console.log("  tier 0 only:");
    line(cheap, "      ");
  } catch (err) {
    console.log(`  tier 0 only: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const page = await ladderFetch(t.url, { ...common, expect: t.expect });
    console.log("  full ladder:");
    line(page, "      ");
    if (t.interesting) {
      console.log(`      links matching ${t.interesting}: ${page.links.filter((h) => t.interesting!.test(h)).length}`);
    }
    const ok = page.engine === t.wants;
    console.log(ok ? "  PASS\n" : `  FAIL: expected engine "${t.wants}", got "${page.engine}"\n`);
    return ok;
  } catch (err) {
    console.log(`  FAIL: ${err instanceof NoResultError ? err.message : String(err)}\n`);
    return false;
  }
}

async function main(): Promise<void> {
  console.log(`fetchladder live smoke run. Browser: ${findChrome()?.path ?? "NONE FOUND"}\n`);
  let failures = 0;
  for (const t of TARGETS) {
    if (!(await run(t))) failures++;
  }
  console.log(failures === 0 ? "All smoke targets behaved as expected." : `${failures} smoke target(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
