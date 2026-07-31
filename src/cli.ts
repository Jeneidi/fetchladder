#!/usr/bin/env node
/**
 * npx fetchladder doctor
 * npx fetchladder fetch <url> [options]
 */

import { doctor, formatDoctor, version } from "./doctor.js";
import { FetchladderError, ladderFetch, type FetchOptions } from "./router.js";
import type { Expectation } from "./signals.js";

const USAGE = `fetchladder ${version()}

  fetchladder doctor
      Report what is installed and what each missing piece would unlock.

  fetchladder fetch <url> [options]
      Fetch a page over plain HTTP, and climb to a real browser only if the
      cheap answer fails the checks.

      --expect-links <n>       require at least n links
      --expect-matching <re>   require links matching this pattern
      --expect-contains <s>    require this text on the page
      --expect-text <n>        require at least n characters of text
      --browser <mode>         auto (default) | never | always
      --headed                 show the browser window
      --no-cache               do not read or write the learned-method cache
      --ignore-robots          fetch a path robots.txt disallows (deliberate)
      --json                   print the result as JSON
      --html                   print the fetched HTML to stdout
`;

function parseArgs(argv: string[]): { flags: Map<string, string>; positional: string[] } {
  const flags = new Map<string, string>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags.set(key, next);
      i++;
    } else {
      flags.set(key, "true");
    }
  }
  return { flags, positional };
}

async function main(): Promise<number> {
  const { flags, positional } = parseArgs(process.argv.slice(2));
  const command = positional[0];

  if (flags.has("version")) {
    console.log(version());
    return 0;
  }
  if (!command || flags.has("help") || command === "help") {
    console.log(USAGE);
    return command ? 0 : 1;
  }

  if (command === "doctor") {
    const report = await doctor();
    if (flags.has("json")) console.log(JSON.stringify(report, null, 2));
    else console.log(formatDoctor(report));
    return 0;
  }

  if (command === "fetch") {
    const url = positional[1];
    if (!url) {
      console.error("fetchladder fetch: a URL is required");
      return 1;
    }

    const expect: Expectation = {};
    if (flags.has("expect-links")) expect.minLinks = Number(flags.get("expect-links"));
    if (flags.has("expect-matching")) expect.matching = new RegExp(flags.get("expect-matching")!);
    if (flags.has("expect-contains")) expect.contains = flags.get("expect-contains")!;
    if (flags.has("expect-text")) expect.minText = Number(flags.get("expect-text"));

    const opts: FetchOptions = {};
    if (Object.keys(expect).length > 0) opts.expect = expect;
    const mode = flags.get("browser");
    if (mode === "never" || mode === "always" || mode === "auto") opts.browser = mode;
    if (flags.has("headed")) opts.headless = false;
    if (flags.has("no-cache")) opts.cache = false;
    if (flags.has("ignore-robots")) opts.ignoreRobots = true;

    const page = await ladderFetch(url, opts);

    if (flags.has("html")) {
      console.log(page.html);
      return 0;
    }
    if (flags.has("json")) {
      const { html: _html, ...rest } = page;
      console.log(JSON.stringify(rest, null, 2));
      return 0;
    }

    console.log(`${page.status} ${page.url}`);
    console.log(`engine:    ${page.engine}${page.escalated ? " (escalated)" : ""}${page.fromCache ? " (from learned cache)" : ""}`);
    console.log(`bytes:     ${page.bytes}`);
    console.log(`text:      ${page.text.length} chars`);
    console.log(`links:     ${page.links.length}`);
    console.log(`took:      ${page.ms}ms`);
    if (page.signals.length > 0) {
      console.log("signals:");
      for (const s of page.signals) console.log(`  ${s.name}: ${s.detail}`);
    }
    return 0;
  }

  console.error(`fetchladder: unknown command "${command}"`);
  console.log(USAGE);
  return 1;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    if (err instanceof FetchladderError) {
      console.error(`${err.name}: ${err.message}`);
      if (err.result) console.error(`  (the failing page came from tier "${err.result.engine}", ${err.result.bytes} bytes)`);
    } else if (err instanceof Error) {
      console.error(`${err.name}: ${err.message}`);
    } else {
      console.error(String(err));
    }
    process.exit(1);
  });
