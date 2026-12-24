<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo.svg">
    <img src="assets/logo-light.svg" alt="fetchladder" width="120" height="120">
  </picture>
</p>

# fetchladder

[![CI](https://github.com/Jeneidi/fetchladder/actions/workflows/ci.yml/badge.svg)](https://github.com/Jeneidi/fetchladder/actions/workflows/ci.yml)
[![license](https://img.shields.io/badge/license-MIT-green)](./LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org)

**Start with plain HTTP. Climb to a real browser only when you can prove the cheap answer was a lie.**

Zero runtime dependencies (a clean install adds 1 package). Nothing is downloaded at install time.

## The problem

A scraper watched a company careers page and returned zero postings for weeks. Nothing alerted, nothing errored, nothing looked wrong. The site had migrated to a different platform and the old selector matched nothing, but the request still returned HTTP 200 with well-formed HTML, so every layer of the stack reported success.

Zero postings is a perfectly valid answer. That is exactly why nobody caught it.

This is the failure mode fetchladder exists for. A cheap fetch can return 200 and still be a lie:

- an empty JavaScript shell that renders on the client
- a login wall where the content used to be
- a bot challenge page that looks like a complete document
- a soft 404 that returns 200 and says "nothing found"
- a rate limit page
- a page that renders perfectly and contains none of what you came for

HTTP clients return 200 and move on. Headless browsers render an empty shell without complaint. Markdown extractors will happily convert a login wall into tidy markdown. fetchladder's contract is the opposite: **tell you when the cheap path lied, then climb until it stops lying.**

## How it works

There are two tiers.

1. **Tier 0, plain HTTP.** Node's global `fetch` with an ordinary browser user agent.
2. **Tier 1, Chromium over CDP.** A real browser for pages that fail the HTTP checks or have a learned browser route.

A detector can trigger one escalation. If the browser also fails the checks, the call throws a typed error. HTTP 5xx errors stop the call immediately.

## Results

[Benchmark script](test/benchmark.ts) · [Raw results](test/benchmark-results.json)

On 2026-12-24, one HTTP request to Apple Careers returned 60 job links. A plain HTTP request to Meta Careers returned 400. Chromium found 11 job links on each measured Meta visit. These counts do not establish that every posting was retrieved.

**Meta Careers timings** on macOS with Node 24.13.0, including browser startup.

| Mode | Runs | Median (ms) | Min (ms) | Max (ms) |
|---|---:|---:|---:|---:|
| Cache disabled | 5 | 14306 | 6919 | 15253 |
| Learned route | 5 | 12749 | 6923 | 14749 |

The learned route skipped HTTP on all five visits. The ranges overlap and either mode could finish first. This sample shows no consistent speedup.

After one warmup, the script alternates which mode runs first in each pair. Both modes launch a fresh browser and require a job link. The cache stores only the route and response statistics. This benchmark does not compare other tools.

Run the benchmark from a built checkout with Chromium installed. It uses a temporary cache and makes live requests. CI skips it.

```bash
npm run build
node dist/test/benchmark.js
```

### fetchladder vs plain fetch vs Playwright vs crawl4ai

Naming what the others are better at, not just what this one does:

| | Plain `fetch` | Playwright | crawl4ai | fetchladder |
|---|---|---|---|---|
| Detects a lying HTTP 200 (empty shell, auth wall, soft 404) | No | No | Not a dedicated feature | Yes, typed signals (`js_shell`, `auth_wall`, `expect_unmet`, ...) |
| Full browser automation surface (iframes, shadow DOM, download interception, actionability retries) | No | Yes | Yes, built on Playwright | No, by design, see Limitations |
| LLM-ready markdown, chunking, extraction strategies | No | No | Yes, its core strength | No, out of scope, see Roadmap |
| Runtime dependencies | 0 | Playwright plus a downloaded browser | Playwright plus several Python packages | 0 |
| Escalates HTTP to a browser automatically, on a verified signal | No | N/A, already a browser | Not signal-driven | Yes, exactly one escalation |

## Install

Not on npm yet. Install from GitHub, which builds on install:

```bash
npm install github:Jeneidi/fetchladder
```

Node 22 or newer. There is no post-install step and no bundled browser. Tier 0 works immediately. Tier 1 uses a Chromium-family browser already on the machine (Chrome, Chromium, Edge or Brave), discovered at runtime.

Check what your machine can do, with or without installing first:

```bash
npx github:Jeneidi/fetchladder doctor   # no install
npx fetchladder doctor                  # once it is a dependency
```

```
fetchladder 0.1.0 (node v24.13.0, darwin arm64)

  [ok]      http         built in, no setup required
  [ok]      chromium     Google Chrome 150.0.7871.187 at /Applications/Google Chrome.app/Contents/MacOS/Google Chrome

  Cache: 0 sites learned (~/Library/Application Support/fetchladder/sites.json)

  Ready. Tier 0 (http) and tier 1 (chromium) available.
```

If no browser is found, `doctor` names exactly what is lost and how to fix it, rather than reporting a vague failure.

## Quickstart

```ts
import { fetch as ladderFetch } from "fetchladder";

const page = await ladderFetch("https://example.com/products?sort=newest");

page.engine;     // "http" | "chromium"   which tier actually answered
page.escalated;  // false                 whether it had to climb
page.signals;    // []                    and why, if it did
page.text;       // readable text
page.links;      // every href on the page
```

### The part that matters: tell it what a good answer looks like

Without an expectation, fetchladder can only catch structural lies. With one, it also catches the semantic lie that opened this README.

```ts
const page = await ladderFetch("https://example.com/careers", {
  expect: { minLinks: 5, matching: /\/job\/\d+/ },
});
```

If HTTP returns zero matching links, that is a verified failure signal, not an answer. fetchladder escalates to Chromium and checks again. If the browser also returns nothing, it throws `NoResultError` instead of handing back an empty array that your code will treat as "no jobs today".

```ts
import { NoResultError } from "fetchladder";

try {
  const page = await ladderFetch(url, { expect: { minLinks: 5, matching: /\/job\/\d+/ } });
  process(page.links);
} catch (err) {
  if (err instanceof NoResultError) {
    // Loud, typed, and it names the evidence:
    //   "neither tier produced an answer. HTTP: js_shell (...). Browser: expect_unmet (...)"
    alertMe(err.message, err.signals);
  }
}
```

### From the command line

```bash
npx fetchladder fetch "https://jobs.apple.com/en-us/search?sort=newest" \
  --expect-links 10 --expect-matching "/en-us/details/"
```

## The signals

Every detector is a pure function over the response. They are unit tested against saved fixtures of each failure mode, which is the cheapest way to falsify this project's premise: if the detectors cannot separate real answers from lies, nothing else here matters.

| Signal | Fires when |
|---|---|
| `server_error` | HTTP 500 through 599. Throws `NoResultError` without retrying, even with `browser: "never"` |
| `blocked` | HTTP 400, 401, 403, 406 or 429 |
| `challenge` | Cloudflare, Turnstile, hCaptcha, reCAPTCHA, DataDome, PerimeterX or Incapsula interstitial |
| `js_shell` | Under 200 characters of text plus an empty app root or a module script |
| `auth_wall` | Redirect chain ends at a sign-in path, or a small page whose main feature is a password field |
| `expect_unmet` | Your `expect` block is not satisfied. This is the silent-zero detector |
| `shrinkage` | Response size falls below 40% of the median for this host, path and engine |
| `transport` | DNS, TLS, connection reset or timeout |

`signals` names are part of the public API. Branch on them.

**What does not trigger escalation**, deliberately: a 404 (that is a real answer, and no browser will turn it into rows), a 200 with plenty of content and no `expect` block (nothing says it is wrong), and slow responses (slow is not wrong). Escalating on ambiguity would give back the cost the cheap tier exists to save.

Precision is tested as carefully as detection. A real article with a sign-in modal is not an auth wall. A real page whose contact form loads reCAPTCHA is not a challenge. A short JSON API response is not an empty shell.

## API

### `fetch(url, options?): Promise<PageResult>`

Aliased as `ladderFetch` for callers who do not want to shadow the global.

| Option | Default | What it does |
|---|---|---|
| `expect` | none | `{ minLinks, matching, contains, minText }`. What a good answer looks like |
| `browser` | `"auto"` | `"never"` refuses to climb, `"always"` starts at the browser |
| `ignoreRobots` | `false` | Fetch a path robots.txt disallows. Deliberate, and logged |
| `allowDomains` | none | Allowed hosts and their subdomains. Checks HTTP redirects, robots.txt and browser navigation before sending requests |
| `minIntervalMs` | `1000` | Minimum gap between requests to the same host |
| `cache` | `true` | Set false to neither read nor write the learned cache |
| `timeoutMs` | `20000` | Per request |
| `settleMs` | `5000` | How long the browser keeps re-reading a page that is still a shell |
| `headless` | `true` | Set false to watch it work |
| `userAgent`, `headers`, `chromePath` | | Overrides |

`PageResult`: `{ url, status, html, text, links, engine, escalated, signals, bytes, ms, fromCache }`.

Errors: `NoResultError`, `BrowserUnavailableError`, `RobotsDisallowedError`, `DomainNotAllowedError`, all extending `FetchladderError` and carrying `.signals` plus the failing `.result`.

### `open(url, options?): Promise<Session>`

The explicit escape hatch for anything stateful or interactive. No routing happens here, because "click this button" has exactly one tier that can do it.

```ts
import { open } from "fetchladder";

const s = await open("https://example.com/login", { session: "my-app" });
await s.fill("#email", "user@example.com");
await s.fill("#password", process.env.PW!);   // your string, see the scope note below
await s.click("button[type=submit]");
await s.waitFor({ url: /\/dashboard/ });
await s.screenshot("/tmp/out.png");
await s.close();                               // cookies persist under the session name
```

Session methods: `goto`, `html`, `text`, `url`, `evaluate`, `click`, `fill`, `waitFor`, `screenshot`, `probe`, `close`. Selectors are CSS.

Named sessions keep a browser profile under the state directory, so cookies survive between runs.

### `doctor(): Promise<DoctorReport>`

What is installed, what is missing, what the missing pieces would unlock, and how many sites have been learned.

## The learned-method cache

**It ships empty.** No bundled table, no seed data, no import path from any other tool. Every install learns its own sites from its own traffic.

A learned browser route skips the initial HTTP probe. Browser startup and page rendering still take time.

- One entry per host, stored outside any repository (`~/Library/Application Support/fetchladder/sites.json` on macOS, `$XDG_STATE_HOME/fetchladder/` on Linux, `%LOCALAPPDATA%` on Windows).
- Size history is separate for each pathname and engine. Queries and fragments are ignored. Each host keeps up to 50 histories of five responses each. Older caches keep their routes and start fresh size histories.
- Two consecutive failures delete the entry outright rather than decaying a score, because deleting self-heals after a site migration.
- Entries older than 30 days are ignored, so a stale lesson never becomes permanent. A cache that never re-probes is how the bug in the opening story becomes forever.

Set `FETCHLADDER_NO_CACHE=1` to disable it entirely, or `FETCHLADDER_CACHE` to relocate it.

## Scope boundary: this is not an anti-detection tool

Stated as hard design rules, not aspirations.

1. **robots.txt is respected by default.** Wildcards and `$` anchors are honoured, longest match wins. Override per call with `ignoreRobots: true`, which is a deliberate act and is logged.
2. **Per-domain rate limiting is on by default**, one request per second, with `Retry-After` honoured.
3. **An optional domain allowlist** rejects off-list navigation with `DomainNotAllowedError`. Chromium also blocks off-list resources intercepted in the attached page. This does not isolate browser traffic from other targets, such as popups or service workers.
4. **No credential handling anywhere in the library.** No keychain integration, no credential store, no login helper, no cookie import from another tool. `fill()` receives a string you already have.
5. **No fingerprint spoofing, no user agent rotation, no proxy rotation, no CAPTCHA solving, no challenge evasion.** fetchladder detects a challenge and reports it as a signal. Detecting a wall is a compatibility feature. Climbing it is a different product, and not this one.

## Limitations

This section is deliberately specific. Read it before adopting.

- **The CDP driver is not a Playwright replacement** and does not try to be. It navigates, waits, reads, clicks, fills, screenshots and persists cookies. It does **not** do out-of-process iframe traversal, shadow DOM piercing, download interception, or actionability auto-retry (waiting for an element to be stable, visible and unobscured). Clicks are dispatched through the element rather than as trusted input events, so a site that specifically checks for trusted events will not be fooled, by design.
- **`expect` is what makes the semantic detector work.** Without it, a soft 404 is structurally indistinguishable from a real page that genuinely has nothing on it today. The test suite asserts this limitation rather than hiding it.
- **Windows tier 1 is unverified.** The Chrome discovery paths are written but have not been run on Windows. Tier 0 is fine there. CI runs on Linux and macOS with Node 22 and 24. Browser tests use Chrome when available.
- **The detectors are regex readers, not a DOM parser.** They answer "is this page a lie", which is a coarse question. They are not a general HTML parsing layer.
- **Rate limiting is per process.** Two processes will not coordinate.
- **Site keys are hostnames**, not registrable domains, so `a.example.com` and `b.example.com` learn separately. That is the safe direction to be wrong in, and it avoids a public suffix list dependency.
- **Pre-1.0**, so minor versions may change the API.

## Roadmap

Deferred from v0.1 on purpose, in rough priority order:

- `extract({ select, fields })`: selector to rows. Needs a real DOM parser, which is the first dependency worth taking.
- `snapshot()`: accessibility tree with stable `@ref` handles, so an agent can address elements without writing CSS selectors.
- `upload()` via `DOM.setFileInputFiles`.
- An optional Playwright adapter for tier 1, used only if the host project already resolves `playwright`, covering the driver gaps listed above.
- Opt-in download of Chrome for Testing when no browser is found.
- A Claude Code plugin manifest and skill file.

## Development

```bash
npm install
npm run build     # tsc to dist/
npm test          # detectors, router, cache, robots, doctor, live browser
npm run smoke     # live run against two real sites. Not part of CI
```

The browser integration tests skip themselves by name when no Chromium-family browser is present. They are never silently passed.

## Why the name

A ladder you climb only as far as you have to. It is infrastructure, not circumvention.

## License

MIT. See [LICENSE](./LICENSE).

fetchladder vendors no third party source and bundles nothing. The CDP client is original work speaking a public protocol.
