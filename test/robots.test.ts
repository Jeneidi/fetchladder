/**
 * robots.txt parsing and matching. Real sites use wildcards, so the parser has
 * to handle them rather than doing prefix comparison.
 */

import { test } from "node:test";
import assert from "node:assert/strict";

import { parseRobots, robotsAllows, robotsAllowsPath, resetRobotsCache } from "../src/robots.js";
import { startServer } from "./server.js";

const WILDCARD_ROBOTS = `
# A ruleset shaped like the ones real career sites publish.
User-agent: somebot
Allow: *

User-agent: *
Disallow: /*cursor=
Disallow: /ajax/
Disallow: /internal/
Disallow: /login/
Disallow: /*.php
Allow: /internal/public/
Disallow: /reports$

Sitemap: https://example.com/sitemap.xml
`;

test("wildcards, anchors and longest-match all work", () => {
  const rules = parseRobots(WILDCARD_ROBOTS);
  const allowed = (p: string) => robotsAllowsPath(rules, p);

  assert.equal(allowed("/jobs"), true);
  assert.equal(allowed("/jobs?q=engineer"), true);
  assert.equal(allowed("/search?cursor=abc123"), false, "* matches inside the path");
  assert.equal(allowed("/ajax/list"), false);
  assert.equal(allowed("/login/"), false);
  assert.equal(allowed("/index.php"), false, "*.php");
  assert.equal(allowed("/internal/secrets"), false);
  assert.equal(allowed("/internal/public/brochure"), true, "longer Allow beats shorter Disallow");
  assert.equal(allowed("/reports"), false, "$ anchors the end");
  assert.equal(allowed("/reports/2026"), true, "and does not match beyond it");
});

test("a group naming our product token wins over the star group", () => {
  const text = "User-agent: *\nDisallow: /\n\nUser-agent: fetchladder\nDisallow: /private\n";
  const rules = parseRobots(text);
  assert.equal(robotsAllowsPath(rules, "/anything"), true);
  assert.equal(robotsAllowsPath(rules, "/private"), false);
});

test("consecutive user-agent lines share one group", () => {
  const text = "User-agent: alpha\nUser-agent: *\nDisallow: /nope\n";
  assert.equal(robotsAllowsPath(parseRobots(text), "/nope"), false);
});

test("an empty Disallow means nothing is disallowed", () => {
  assert.equal(robotsAllowsPath(parseRobots("User-agent: *\nDisallow:\n"), "/anything"), true);
});

test("comments and blank lines are ignored", () => {
  const rules = parseRobots("# comment\n\nUser-agent: *  # trailing\nDisallow: /x # here\n");
  assert.equal(robotsAllowsPath(rules, "/x"), false);
  assert.equal(robotsAllowsPath(rules, "/y"), true);
});

test("no rules at all means everything is allowed", () => {
  assert.equal(robotsAllowsPath(parseRobots(""), "/anything"), true);
});

test("a served robots.txt is fetched, applied and memoised", async () => {
  resetRobotsCache();
  const server = await startServer({
    "/robots.txt": { body: "User-agent: *\nDisallow: /private\n", contentType: "text/plain" },
  });
  try {
    assert.equal(await robotsAllows(`${server.origin}/public`), true);
    assert.equal(await robotsAllows(`${server.origin}/private/page`), false);
    assert.equal(server.hits.get("/robots.txt"), 1, "fetched once per origin, then memoised");
  } finally {
    await server.close();
  }
});

test("a missing robots.txt is not a prohibition", async () => {
  resetRobotsCache();
  const server = await startServer({ "/robots.txt": { status: 404, body: "nope" } });
  try {
    assert.equal(await robotsAllows(`${server.origin}/anything`), true);
  } finally {
    await server.close();
  }
});
