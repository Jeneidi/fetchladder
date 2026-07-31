/**
 * doctor has to be correct in the state a new user is actually in, which is
 * the state most easily left broken: nothing installed.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, test } from "node:test";
import assert from "node:assert/strict";

import { doctor, formatDoctor } from "../src/doctor.js";

let tmp: string;

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "fetchladder-doctor-"));
  process.env["FETCHLADDER_CACHE"] = join(tmp, "sites.json");
});

test("with no browser, doctor says what is missing and what it would unlock", async () => {
  process.env["CHROME_PATH"] = join(tmp, "no-such-browser");
  const report = await doctor();

  assert.equal(report.ready, true, "tier 0 always works, so the tool is never simply broken");
  assert.equal(report.canEscalate, false);

  const http = report.backends.find((b) => b.id === "http");
  assert.equal(http?.status, "ok");

  const chromium = report.backends.find((b) => b.id === "chromium");
  assert.equal(chromium?.status, "absent");
  assert.equal((chromium?.unlocks ?? []).length > 0, true, "a missing backend must state what is lost");
  assert.equal(typeof chromium?.install, "string");

  const text = formatDoctor(report);
  assert.match(text, /\[absent\]\s+chromium/);
  assert.match(text, /unlocks:/);
  assert.match(text, /install:/);
  assert.match(text, /one rung/);
});

test("with a browser, doctor reports it and says the ladder is complete", async () => {
  process.env["CHROME_PATH"] = process.execPath;
  const report = await doctor();
  assert.equal(report.canEscalate, true);
  assert.equal(report.backends.find((b) => b.id === "chromium")?.status, "ok");
  assert.match(formatDoctor(report), /Tier 0 \(http\) and tier 1 \(chromium\) available/);
});

test("the cache is reported, and it starts empty", async () => {
  process.env["CHROME_PATH"] = process.execPath;
  const report = await doctor();
  assert.equal(report.sitesLearned, 0, "fetchladder ships with nothing learned");
  assert.match(formatDoctor(report), /Cache: 0 sites learned/);
});

test("doctor reports a real version, not a placeholder", async () => {
  const report = await doctor();
  assert.match(report.version, /^\d+\.\d+\.\d+/);
});
