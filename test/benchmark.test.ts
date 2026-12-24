import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

test("README timings match the saved Meta visits", () => {
  const readme = readFileSync(new URL("../../README.md", import.meta.url), "utf8");
  const data = JSON.parse(readFileSync(new URL("../../test/benchmark-results.json", import.meta.url), "utf8"));
  assert.equal(data.runs.length, 10);
  for (const cached of [false, true]) {
    const times: number[] = [];
    for (const run of data.runs) {
      if (run.fromCache !== cached) continue;
      assert.equal(run.status, 200);
      assert.equal(run.engine, "chromium");
      assert.equal(run.escalated, !cached);
      assert.ok(run.jobLinks > 0);
      times.push(run.ms);
    }
    assert.equal(times.length, 5);
    times.sort((a, b) => a - b);
    const label = cached ? "Learned route" : "Cache disabled";
    const row = `| ${label} | 5 | ${times[2]} | ${times[0]} | ${times[4]} |`;
    assert.ok(readme.includes(row), `Expected README row: ${row}`);
  }
});
