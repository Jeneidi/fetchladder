/**
 * Tier 1 against a real browser and a real local server.
 *
 * These are skipped, loudly and by name, when no Chromium-family browser is
 * present. They are never silently passed.
 */

import { readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import assert from "node:assert/strict";

import { findChrome } from "../src/cdp/launch.js";
import { Session, browserProbe } from "../src/cdp/page.js";
import { httpProbe, resetPacing } from "../src/http.js";
import { resetRobotsCache } from "../src/robots.js";
import { DomainNotAllowedError, ladderFetch } from "../src/router.js";
import { detect } from "../src/signals.js";
import { startServer, type TestServer } from "./server.js";

const chrome = findChrome();
const skip = chrome ? false : "no Chromium-family browser found on this machine";

let server: TestServer;
let tmp: string;

before(async () => {
  tmp = mkdtempSync(join(tmpdir(), "fetchladder-cdp-"));
  process.env["FETCHLADDER_CACHE"] = join(tmp, "sites.json");
  resetRobotsCache();
  resetPacing();
  server = await startServer({
    "/delayed": { file: "delayed-render.html" },
    "/form": { file: "form.html" },
    "/moved": { redirectTo: "/delayed", status: 302 },
  });
});

after(async () => {
  if (server) await server.close();
});

test("HTTP sees a shell where the browser sees a real page", { skip }, async () => {
  const cheap = await httpProbe(`${server.origin}/delayed`);
  assert.deepEqual(
    detect(cheap).map((s) => s.name),
    ["js_shell"],
    "plain HTTP gets an empty mount point and the detector says so",
  );

  const rich = await browserProbe(`${server.origin}/delayed`, { settleMs: 8_000 });
  assert.deepEqual(detect(rich).map((s) => s.name), [], "the browser gets an answer");
  assert.match(rich.html, /Site Reliability Engineer/);
  assert.equal(rich.status, 200);
});

test("the full ladder escalates to a real browser and returns the rendered rows", { skip }, async () => {
  const page = await ladderFetch(`${server.origin}/delayed`, {
    expect: { minLinks: 6, matching: /\/details\/\d+/ },
    minIntervalMs: 0,
    settleMs: 8_000,
    cache: false,
  });
  assert.equal(page.engine, "chromium");
  assert.equal(page.escalated, true);
  assert.equal(page.links.filter((h) => /\/details\/\d+/.test(h)).length, 6);
  assert.deepEqual(page.signals.map((s) => s.name), ["js_shell", "expect_unmet"]);
});

test("the browser tier records the redirect chain and the final URL", { skip }, async () => {
  const probe = await browserProbe(`${server.origin}/moved`, { allowDomains: ["127.0.0.1"], settleMs: 8_000 });
  assert.match(probe.url, /\/delayed$/);
  assert.equal((probe.redirects ?? []).length >= 2, true);
});

test("Chromium stops off-list redirects before sending a request", { skip }, async (t) => {
  const local = await startServer({
    "/start": { redirectTo: server.origin.replace("127.0.0.1", "localhost") + "/outside" },
  });
  t.after(() => local.close());
  await assert.rejects(
    ladderFetch(local.origin + "/start", {
      browser: "always", allowDomains: ["127.0.0.1"], cache: false, settleMs: 0,
    }),
    DomainNotAllowedError,
  );
  assert.equal(server.hits.has("/outside"), false);
});

test("Chromium blocks off-list subresources and script navigation", { skip }, async (t) => {
  const outside = server.origin.replace("127.0.0.1", "localhost");
  const local = await startServer({
    "/page": { body: `<script src="${outside}/other.js"></script><script>location.href = "${outside}/other"</script>` },
  });
  t.after(() => local.close());
  await assert.rejects(
    ladderFetch(local.origin + "/page", { browser: "always", allowDomains: ["127.0.0.1"], cache: false }),
    DomainNotAllowedError,
  );
  assert.equal(server.hits.has("/other.js"), false);
  assert.equal(server.hits.has("/other"), false);
});

test("a session can fill, click and wait", { skip }, async () => {
  const session = await Session.start({});
  try {
    await session.goto(`${server.origin}/form`);
    await session.fill("#q", "brake pads");
    await session.fill("#size", "medium");
    await session.click("#go");
    await session.waitFor({ text: "Found 3 results", timeoutMs: 5_000 });
    assert.match(await session.text(), /Found 3 results for brake pads in size medium/);
  } finally {
    await session.close();
  }
});

test("a session screenshots to a real PNG", { skip }, async () => {
  const session = await Session.start({});
  const out = join(tmp, "shot.png");
  try {
    await session.goto(`${server.origin}/form`);
    await session.screenshot(out);
    const magic = readFileSync(out).subarray(0, 8);
    assert.deepEqual([...magic], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "PNG magic bytes");
  } finally {
    await session.close();
  }
});

test("a missing selector fails loudly rather than silently doing nothing", { skip }, async () => {
  const session = await Session.start({});
  try {
    await session.goto(`${server.origin}/form`);
    await assert.rejects(() => session.click("#does-not-exist"), /no element matched/);
    await assert.rejects(() => session.fill("#also-missing", "x"), /no element matched/);
  } finally {
    await session.close();
  }
});
