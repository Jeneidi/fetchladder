/**
 * The escalation loop, against a real local HTTP server.
 *
 * Tier 0 is genuine HTTP. Tier 1 is swapped for a stub, so these tests run
 * identically on a machine with no browser. CHROME_PATH is pointed at a file
 * that exists so the availability check passes deterministically everywhere.
 */

import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { SiteCache } from "../src/cache.js";
import { resetPacing } from "../src/http.js";
import { resetRobotsCache } from "../src/robots.js";
import {
  BrowserUnavailableError,
  DomainNotAllowedError,
  NoResultError,
  RobotsDisallowedError,
  ladderFetch,
  setBrowserTier,
} from "../src/router.js";
import type { Probe } from "../src/signals.js";
import { fixture, startServer, type TestServer } from "./server.js";

const NO_PACING = { minIntervalMs: 0 } as const;
const JOB_LINKS = { minLinks: 5, matching: /\/details\/\d+/ };

let server: TestServer;
let tmp: string;

before(async () => {
  server = await startServer({
    "/good": { file: "real-listing.html" },
    "/small": { body: "<p>Open</p>" },
    "/down": { status: 503, body: "<p>Service unavailable</p>" },
    "/shell": { file: "spa-shell.html" },
    "/soft404": { file: "soft-404.html" },
    "/blocked": { file: "gateway-400.html", status: 400 },
    "/challenge": { file: "cloudflare-just-a-moment.html", status: 403 },
    "/gone": { file: "soft-404.html", status: 404 },
    "/private": { file: "real-listing.html" },
    "/robots.txt": { body: "User-agent: *\nDisallow: /private\n", contentType: "text/plain" },
  });
});

after(async () => {
  await server.close();
});

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "fetchladder-test-"));
  process.env["FETCHLADDER_CACHE"] = join(tmp, "sites.json");
  process.env["CHROME_PATH"] = process.execPath; // "a browser exists", without launching one
  resetRobotsCache();
  resetPacing();
});

/** A stub tier 1 that returns the given fixture and counts its calls. */
function stubBrowser(file: string, status = 200) {
  const calls: string[] = [];
  const restore = setBrowserTier(async (url): Promise<Probe> => {
    calls.push(url);
    const html = fixture(file);
    return { url, status, html, bytes: Buffer.byteLength(html), contentType: "text/html" };
  });
  return { calls, restore };
}

test("a clean page is answered by tier 0 and never touches the browser", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    const page = await ladderFetch(`${server.origin}/good`, { expect: JOB_LINKS, ...NO_PACING });
    assert.equal(page.engine, "http");
    assert.equal(page.escalated, false);
    assert.deepEqual(page.signals, []);
    assert.equal(browser.calls.length, 0);
    assert.equal(page.links.length > 20, true);
  } finally {
    browser.restore();
  }
});

test("an empty JS shell escalates exactly once and reports why", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    const page = await ladderFetch(`${server.origin}/shell`, { expect: JOB_LINKS, ...NO_PACING });
    assert.equal(page.engine, "chromium");
    assert.equal(page.escalated, true);
    // Two independent detectors agree: the page is a shell, and it contains
    // none of the rows the caller came for.
    assert.deepEqual(page.signals.map((s) => s.name), ["js_shell", "expect_unmet"]);
    assert.equal(browser.calls.length, 1, "climbs exactly once");
  } finally {
    browser.restore();
  }
});

test("the silent zero escalates: HTTP 200 that contains none of what was asked for", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    const page = await ladderFetch(`${server.origin}/soft404`, { expect: JOB_LINKS, ...NO_PACING });
    assert.equal(page.engine, "chromium");
    assert.deepEqual(page.signals.map((s) => s.name), ["expect_unmet"]);
  } finally {
    browser.restore();
  }
});

test("the same page without an expectation does not escalate", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    const page = await ladderFetch(`${server.origin}/soft404`, NO_PACING);
    assert.equal(page.engine, "http");
    assert.equal(browser.calls.length, 0);
  } finally {
    browser.restore();
  }
});

test("a plain 503 throws without climbing or learning a success", async (t) => {
  const browser = stubBrowser("real-listing.html");
  t.after(browser.restore);
  await assert.rejects(ladderFetch(`${server.origin}/down`, NO_PACING), (err) => {
    assert.ok(err instanceof NoResultError);
    assert.equal(err.result?.status, 503);
    assert.deepEqual(err.signals, [{ name: "server_error", detail: "HTTP 503" }]);
    return true;
  });
  assert.equal(browser.calls.length, 0);
  assert.equal(new SiteCache().count(), 0);
});

test("a hard block escalates", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    const page = await ladderFetch(`${server.origin}/blocked`, NO_PACING);
    assert.equal(page.engine, "chromium");
    assert.deepEqual(page.signals.map((s) => s.name), ["blocked"]);
  } finally {
    browser.restore();
  }
});

test("a 404 is a real answer: no browser is launched for it", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    await assert.rejects(
      () => ladderFetch(`${server.origin}/gone`, { expect: JOB_LINKS, ...NO_PACING }),
      (err: unknown) => {
        assert.ok(err instanceof NoResultError);
        assert.match(err.message, /HTTP 404/);
        return true;
      },
    );
    assert.equal(browser.calls.length, 0, "a browser cannot turn a 404 into rows");
  } finally {
    browser.restore();
  }
});

test("when both tiers fail, it throws instead of returning a thin page", async () => {
  const browser = stubBrowser("spa-shell.html");
  try {
    await assert.rejects(
      () => ladderFetch(`${server.origin}/shell`, { expect: JOB_LINKS, ...NO_PACING }),
      (err: unknown) => {
        assert.ok(err instanceof NoResultError);
        assert.equal(err.result?.engine, "chromium");
        assert.match(err.message, /neither tier/);
        return true;
      },
    );
    assert.equal(browser.calls.length, 1, "no retry loop");
  } finally {
    browser.restore();
  }
});

test("browser: never degrades to a labelled result instead of throwing", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    const page = await ladderFetch(`${server.origin}/blocked`, { browser: "never", ...NO_PACING });
    assert.equal(page.engine, "http");
    assert.equal(page.status, 400);
    assert.deepEqual(page.signals.map((s) => s.name), ["blocked"]);
    assert.equal(browser.calls.length, 0);
  } finally {
    browser.restore();
  }
});

test("with no browser on the machine, the failure names the fix", async () => {
  // An explicit CHROME_PATH that does not exist means "no browser", on every
  // platform, whether or not the test machine happens to have Chrome.
  process.env["CHROME_PATH"] = join(tmp, "no-such-browser");
  const browser = stubBrowser("real-listing.html");
  try {
    await assert.rejects(
      () => ladderFetch(`${server.origin}/challenge`, NO_PACING),
      (err: unknown) => {
        assert.ok(err instanceof BrowserUnavailableError);
        assert.match(err.message, /doctor/);
        return true;
      },
    );
  } finally {
    browser.restore();
  }
});

test("robots.txt is respected by default, and overridable on purpose", async () => {
  await assert.rejects(
    () => ladderFetch(`${server.origin}/private`, NO_PACING),
    (err: unknown) => err instanceof RobotsDisallowedError,
  );

  resetRobotsCache();
  const page = await ladderFetch(`${server.origin}/private`, { ignoreRobots: true, ...NO_PACING });
  assert.equal(page.status, 200);
});

test("an allowlist keeps a scoped agent inside its domains", async () => {
  await assert.rejects(
    () => ladderFetch(`${server.origin}/good`, { allowDomains: ["example.com"], ...NO_PACING }),
    (err: unknown) => err instanceof DomainNotAllowedError,
  );
});

test("HTTP checks every redirect before contacting the next host", async (t) => {
  const local = await startServer({
    "/start": { redirectTo: "/second" },
    "/second": { redirectTo: server.origin.replace("127.0.0.1", "localhost") + "/outside" },
  });
  t.after(() => local.close());
  await assert.rejects(
    ladderFetch(local.origin + "/start", { allowDomains: ["127.0.0.1"], browser: "never", ...NO_PACING }),
    DomainNotAllowedError,
  );
  assert.equal(local.hits.get("/second"), 1);
  assert.equal(server.hits.has("/outside"), false);
});

test("robots.txt redirects stay on the allowlist", async (t) => {
  const local = await startServer({
    "/robots.txt": { redirectTo: server.origin.replace("127.0.0.1", "localhost") + "/outside-robots" },
  });
  t.after(() => local.close());
  await assert.rejects(ladderFetch(local.origin, { allowDomains: ["127.0.0.1"] }), DomainNotAllowedError);
  assert.equal(server.hits.has("/outside-robots"), false);
});

// --- the learned-method cache ----------------------------------------------

test("a small page after large listings stays on HTTP", async (t) => {
  const browser = stubBrowser("soft-404.html");
  t.after(browser.restore);
  for (let i = 0; i < 3; i++) await ladderFetch(`${server.origin}/good?page=${i}`, NO_PACING);
  const page = await ladderFetch(server.origin + "/small", NO_PACING);
  assert.deepEqual(page.signals, []);
  assert.equal(browser.calls.length, 0);
});

test("shrinkage compares the same path and engine across queries", async (t) => {
  const browser = stubBrowser("soft-404.html");
  t.after(browser.restore);
  const url = server.origin + "/small";
  new SiteCache().recordSuccess(url + "?old", "http", 10_000);
  const page = await ladderFetch(url, NO_PACING);
  assert.equal(page.engine, "chromium");
  assert.deepEqual(page.signals.map((s) => s.name), ["shrinkage"]);
});

test("a learned site skips tier 0 entirely on the next visit", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    await ladderFetch(`${server.origin}/shell`, { expect: JOB_LINKS, ...NO_PACING });
    const afterFirst = server.hits.get("/shell") ?? 0;

    const second = await ladderFetch(`${server.origin}/shell`, { expect: JOB_LINKS, ...NO_PACING });
    assert.equal(second.engine, "chromium");
    assert.equal(second.fromCache, true);
    assert.equal(second.escalated, false, "it did not have to climb, it started at the top");
    assert.equal(server.hits.get("/shell") ?? 0, afterFirst, "tier 0 was not asked again");
    assert.equal(browser.calls.length, 2);
  } finally {
    browser.restore();
  }
});

test("the cache records the engine and the signal that justified it", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    await ladderFetch(`${server.origin}/shell`, { expect: JOB_LINKS, ...NO_PACING });
    const entry = new SiteCache().get(`${server.origin}/shell`);
    assert.equal(entry?.engine, "chromium");
    assert.equal(entry?.reason, "js_shell");
    assert.equal(entry?.confirmed, 1);
  } finally {
    browser.restore();
  }
});

test("two failures delete the lesson, so the next visit starts from tier 0", async () => {
  const good = stubBrowser("real-listing.html");
  await ladderFetch(`${server.origin}/shell`, { expect: JOB_LINKS, ...NO_PACING });
  good.restore();

  const bad = stubBrowser("spa-shell.html");
  try {
    for (let i = 0; i < 2; i++) {
      await assert.rejects(() => ladderFetch(`${server.origin}/shell`, { expect: JOB_LINKS, ...NO_PACING }));
    }
    assert.equal(new SiteCache().get(`${server.origin}/shell`), undefined, "entry deleted, not decayed");
  } finally {
    bad.restore();
  }
});

test("an entry older than 30 days is ignored and the site is re-probed", async () => {
  const cachePath = process.env["FETCHLADDER_CACHE"]!;
  const host = new URL(server.origin).hostname;
  writeFileSync(
    cachePath,
    JSON.stringify({
      version: 1,
      sites: {
        [host]: {
          engine: "chromium",
          confirmed: 9,
          failed: 0,
          last_ok: new Date(Date.now() - 31 * 24 * 3_600_000).toISOString(),
          median_bytes: 1000,
          recent_bytes: [1000],
        },
      },
    }),
  );

  const browser = stubBrowser("real-listing.html");
  try {
    const page = await ladderFetch(`${server.origin}/good`, { expect: JOB_LINKS, ...NO_PACING });
    assert.equal(page.engine, "http", "a stale lesson does not pin the site to the browser forever");
    assert.equal(browser.calls.length, 0);
  } finally {
    browser.restore();
  }
});

test("cache: false neither reads nor writes", async () => {
  const browser = stubBrowser("real-listing.html");
  try {
    await ladderFetch(`${server.origin}/shell`, { expect: JOB_LINKS, cache: false, ...NO_PACING });
    assert.equal(new SiteCache().count(), 0);
  } finally {
    browser.restore();
  }
});
