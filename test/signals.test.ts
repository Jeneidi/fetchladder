/**
 * The suite that falsifies the premise, if the premise is false.
 *
 * fetchladder claims it can tell a real answer from a page that only looks
 * like one. Every fixture below is one of those two things, and the detectors
 * have to sort them without a single false positive on the real ones.
 */

import { readFileSync } from "node:fs";
import { test } from "node:test";
import assert from "node:assert/strict";

import { detect, evaluateExpectation, type Expectation, type Probe, type SignalName } from "../src/signals.js";

// Tests run compiled, from dist/test/, so the fixtures live two levels up.
const FIXTURES = new URL("../../test/fixtures/", import.meta.url);

function fixture(name: string): string {
  return readFileSync(new URL(name, FIXTURES), "utf8");
}

function probe(name: string, over: Partial<Probe> = {}): Probe {
  const html = fixture(name);
  return {
    url: "https://careers.example.com/search?sort=newest",
    status: 200,
    html,
    bytes: Buffer.byteLength(html),
    contentType: name.endsWith(".json") ? "application/json" : "text/html; charset=utf-8",
    ...over,
  };
}

function names(p: Probe, opts?: { expect?: Expectation; medianBytes?: number }): SignalName[] {
  return detect(p, opts).map((s) => s.name).sort();
}

const JOB_LINKS: Expectation = { minLinks: 5, matching: /\/details\/\d+/ };

// --- Real answers. Not one of these may escalate. ---------------------------

test("a server-rendered listing produces no signals", () => {
  assert.deepEqual(names(probe("real-listing.html")), []);
});

test("a server-rendered listing satisfies an expectation about its rows", () => {
  assert.deepEqual(names(probe("real-listing.html"), { expect: JOB_LINKS }), []);
});

test("a real article is not an auth wall just because it has a sign-in modal", () => {
  assert.deepEqual(names(probe("real-article-with-login-modal.html")), []);
});

test("a real page is not a challenge just because it loads reCAPTCHA", () => {
  assert.deepEqual(names(probe("real-page-with-recaptcha.html")), []);
});

test("a short JSON API response is an answer, not an empty shell", () => {
  assert.deepEqual(names(probe("json-api.json")), []);
});

test("a 404 is a real answer and never escalates on its own", () => {
  assert.deepEqual(names(probe("real-listing.html", { status: 404 })), []);
});

test("a slow but complete page is not wrong, and slowness is not a signal", () => {
  // There is deliberately no latency input to detect(). Slow is not wrong.
  assert.deepEqual(names(probe("real-listing.html", { bytes: 310_994 })), []);
});

// --- Lies. Every one of these has to be caught. -----------------------------

test("silent zero: HTTP 200, renders fine, contains none of what you asked for", () => {
  assert.deepEqual(names(probe("soft-404.html"), { expect: JOB_LINKS }), ["expect_unmet"]);
});

test("silent zero is invisible without an expectation, which is why expect exists", () => {
  // This is the honest limitation, asserted rather than glossed over: with no
  // expect block, a soft 404 is structurally indistinguishable from a real
  // page that happens to have nothing on it today.
  assert.deepEqual(names(probe("soft-404.html")), []);
});

test("empty JS shell: self-closing app root with no content", () => {
  assert.deepEqual(names(probe("spa-shell.html")), ["js_shell"]);
});

test("empty JS shell: module script and an empty mount point", () => {
  assert.deepEqual(names(probe("spa-shell-module.html")), ["js_shell"]);
});

test("auth wall: a sign-in page served in place of the content", () => {
  assert.deepEqual(names(probe("login-wall.html")), ["auth_wall"]);
});

test("auth wall: a redirect chain that ends at /login", () => {
  const p = probe("login-wall.html", {
    url: "https://careers.example.com/login?next=%2Fsearch",
    redirects: ["https://careers.example.com/search", "https://careers.example.com/login?next=%2Fsearch"],
  });
  assert.deepEqual(names(p), ["auth_wall"]);
});

test("challenge: Cloudflare 'Just a moment' interstitial behind a 403", () => {
  assert.deepEqual(names(probe("cloudflare-just-a-moment.html", { status: 403 })), ["blocked", "challenge"]);
});

test("challenge: the same interstitial served with HTTP 200 is still caught", () => {
  // The status code catches one of the four measured failure modes. This is
  // the case that proves the body detector stands on its own.
  assert.deepEqual(names(probe("cloudflare-just-a-moment.html", { status: 200 })), ["challenge"]);
});

test("challenge: a contentless page whose only feature is a Turnstile widget", () => {
  assert.deepEqual(names(probe("turnstile-interstitial.html")), ["challenge"]);
});

test("blocked: HTTP 400 gateway rejection", () => {
  assert.deepEqual(names(probe("gateway-400.html", { status: 400 })), ["blocked"]);
});

test("blocked: HTTP 403 that is also an interstitial, caught by two detectors", () => {
  assert.deepEqual(names(probe("blocked-403-cloudflare.html", { status: 403 })), ["blocked", "challenge"]);
});

test("blocked: HTTP 429 rate limit page", () => {
  assert.deepEqual(names(probe("rate-limited-429.html", { status: 429 })), ["blocked"]);
});

test("blocked: HTTP 406 fingerprint rejection", () => {
  assert.deepEqual(names(probe("gateway-400.html", { status: 406 })), ["blocked"]);
});

test("transport failure is reported alone, since nothing else can be judged", () => {
  const p = probe("real-listing.html", { error: "getaddrinfo ENOTFOUND careers.example.com" });
  assert.deepEqual(names(p), ["transport"]);
});

// --- Shrinkage, the signal that would have caught the migration -------------

test("shrinkage: a page that collapsed against its learned size", () => {
  const p = probe("soft-404.html", { bytes: 1_800 });
  assert.deepEqual(names(p, { medianBytes: 189_906 }), ["shrinkage"]);
});

test("shrinkage does not fire on normal page-to-page variation", () => {
  const p = probe("real-listing.html", { bytes: 150_000 });
  assert.deepEqual(names(p, { medianBytes: 189_906 }), []);
});

test("shrinkage does not fire with nothing learned yet", () => {
  const p = probe("soft-404.html", { bytes: 1_800 });
  assert.deepEqual(names(p, { medianBytes: 0 }), []);
});

// --- Expectation evaluation -------------------------------------------------

test("expectation: link count and pattern", () => {
  const listing = fixture("real-listing.html");
  assert.equal(evaluateExpectation(listing, { minLinks: 20, matching: /\/details\/\d+/ }).ok, true);
  assert.equal(evaluateExpectation(listing, { minLinks: 21, matching: /\/details\/\d+/ }).ok, false);
  assert.equal(evaluateExpectation(listing, { matching: /\/nothing-here\// }).ok, false);
});

test("expectation: substring and minimum text", () => {
  const listing = fixture("real-listing.html");
  assert.equal(evaluateExpectation(listing, { contains: "Staff Software Engineer" }).ok, true);
  assert.equal(evaluateExpectation(listing, { contains: "Chief Vibes Officer" }).ok, false);
  assert.equal(evaluateExpectation(listing, { minText: 2_000 }).ok, true);
  assert.equal(evaluateExpectation(fixture("spa-shell.html"), { minText: 2_000 }).ok, false);
});

test("expectation: a string is matched literally, not as a pattern", () => {
  assert.equal(evaluateExpectation("<p>cost is 1+1 dollars</p>", { contains: "1+1" }).ok, true);
});

test("no expectation is always satisfied", () => {
  assert.equal(evaluateExpectation("<html></html>", undefined).ok, true);
});

test("URLs inside an inline script are not links on the page", () => {
  // Regression guard. A shell whose bundle mentions item URLs must not be able
  // to satisfy minLinks: that would let an unrendered page pass as an answer,
  // which is the exact failure this library exists to prevent.
  const shell =
    `<html><body><div id="app"></div><script>` +
    `var rows=['<a href="/details/1">A</a>','<a href="/details/2">B</a>',` +
    `'<a href="/details/3">C</a>','<a href="/details/4">D</a>',` +
    `'<a href="/details/5">E</a>','<a href="/details/6">F</a>'];` +
    `</script></body></html>`;
  const want: Expectation = { minLinks: 5, matching: /\/details\/\d+/ };
  assert.equal(evaluateExpectation(shell, want).ok, false);

  const p: Probe = { url: "https://example.com/search", status: 200, html: shell, bytes: shell.length, contentType: "text/html" };
  assert.deepEqual(names(p, { expect: want }), ["expect_unmet", "js_shell"]);
});
