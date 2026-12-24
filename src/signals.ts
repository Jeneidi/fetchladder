/**
 * The failure detectors. This file is the reason fetchladder exists.
 *
 * Every function here is pure: (probe) => Signal[]. No network, no clock, no
 * disk. That is what makes the fixture suite in test/ a real regression guard
 * on the whole value proposition.
 *
 * A signal means "the cheap tier returned something that is not an answer".
 * It never means "this looks a bit thin". Ambiguity is not a signal, because
 * escalating on ambiguity gives back the cost the cheap tier exists to save.
 */

import {
  bodyText,
  hasEmptyAppRoot,
  hasModuleScript,
  hasPasswordInput,
  isHtmlLike,
  links as extractLinks,
} from "./html.js";

export type SignalName =
  | "blocked"
  | "server_error"
  | "challenge"
  | "js_shell"
  | "auth_wall"
  | "expect_unmet"
  | "shrinkage"
  | "transport";

export interface Signal {
  /** Stable identifier. Part of the public contract: callers branch on it. */
  name: SignalName;
  /** Human-readable evidence for why it fired. */
  detail: string;
}

/**
 * What a good answer looks like. Without one of these, the detectors can only
 * catch structural lies (blocks, challenges, shells, auth walls). With one,
 * they also catch the semantic lie: a page that renders perfectly and contains
 * none of what you came for.
 */
export interface Expectation {
  /** Minimum number of links (matching `matching`, if given). */
  minLinks?: number;
  /** Links must match this. Implies at least one match. */
  matching?: RegExp | string;
  /** Page text or HTML must contain this. */
  contains?: RegExp | string;
  /** Minimum length of extracted page text. */
  minText?: number;
}

/** What a tier produced, normalised so the detectors can be pure. */
export interface Probe {
  /** Final URL after any redirects. */
  url: string;
  status: number;
  html: string;
  bytes: number;
  contentType?: string;
  /** Every URL in the redirect chain, final URL last. */
  redirects?: string[];
  /** Raw Retry-After header, if the server sent one. */
  retryAfter?: string;
  /** Set when the request never completed (DNS, TLS, reset, timeout). */
  error?: string;
}

export interface DetectOptions {
  expect?: Expectation;
  /** Learned typical byte count for this path and engine, powers the shrinkage signal. */
  medianBytes?: number;
}

/** Statuses that mean "you were refused", not "here is the page". */
export const BLOCK_STATUSES = new Set([400, 401, 403, 406, 429]);

/** Statuses where a browser cannot help: the answer is real, it is just empty. */
export const TERMINAL_STATUSES = new Set([404, 410]);

/** Below this much text, a page is not showing anyone anything. */
const EMPTY_TEXT_CHARS = 200;

/**
 * Markers that only ever appear on an interstitial, never on real content.
 * These fire regardless of how much text the page has.
 */
const CHALLENGE_STRONG: Array<[RegExp, string]> = [
  [/<title>\s*just a moment/i, "Cloudflare 'Just a moment' interstitial"],
  [/cf-browser-verification|cf_chl_opt|__cf_chl_|cf-challenge-running/i, "Cloudflare challenge runtime"],
  [/checking your browser before accessing/i, "'Checking your browser' interstitial"],
  [/enable javascript and cookies to continue/i, "Cloudflare JS/cookie gate"],
  [/attention required!\s*\|\s*cloudflare/i, "Cloudflare block page"],
  [/_incapsula_resource|incap_ses_/i, "Imperva/Incapsula interstitial"],
  [/geo\.captcha-delivery\.com/i, "DataDome challenge"],
  [/px-captcha|_pxhd|captcha\.px-cdn\.net/i, "PerimeterX challenge"],
];

/**
 * CAPTCHA vendors that also appear on perfectly real pages (a contact form, a
 * newsletter signup). These only count as a challenge when the page has
 * essentially no content, which is what an interstitial looks like.
 *
 * ponytail: a text-length gate, not a classifier. Precision matters more than
 * cleverness here, and test/fixtures/real-page-with-recaptcha.html is the guard.
 */
const CHALLENGE_WEAK: Array<[RegExp, string]> = [
  [/challenges\.cloudflare\.com\/turnstile/i, "Cloudflare Turnstile widget on a contentless page"],
  [/(js\.)?hcaptcha\.com\/(1\/api|captcha)/i, "hCaptcha widget on a contentless page"],
  [/google\.com\/recaptcha\/api/i, "reCAPTCHA widget on a contentless page"],
];
const CHALLENGE_WEAK_MAX_TEXT = 1000;

/** Path segments that mean the site sent you to a sign-in page. */
const AUTH_PATH = /\/(login|log-in|signin|sign-in|sign_in|auth|authenticate|sso|session\/new|account\/login|users\/sign_in)(\/|$|\?)/i;

/** Above this much text, a password field is a login modal on a real page. */
const AUTH_WALL_MAX_TEXT = 2000;

/** A repeat fetch under this fraction of the learned size is suspicious. */
const SHRINKAGE_RATIO = 0.4;

function asRegExp(v: RegExp | string): RegExp {
  return typeof v === "string" ? new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : v;
}

/**
 * Check a caller's expectation against a page. Exported because the browser
 * tier polls it while a slow app hydrates, rather than waiting a fixed time.
 */
export function evaluateExpectation(
  html: string,
  expect: Expectation | undefined,
): { ok: true } | { ok: false; detail: string } {
  if (!expect) return { ok: true };

  if (expect.matching !== undefined || expect.minLinks !== undefined) {
    const all = extractLinks(html);
    const wanted = expect.matching === undefined ? all : all.filter((h) => asRegExp(expect.matching!).test(h));
    const need = expect.minLinks ?? 1;
    if (wanted.length < need) {
      const where = expect.matching === undefined ? "links" : `links matching ${String(expect.matching)}`;
      return { ok: false, detail: `expected >= ${need} ${where}, found ${wanted.length}` };
    }
  }

  if (expect.contains !== undefined) {
    const re = asRegExp(expect.contains);
    if (!re.test(bodyText(html)) && !re.test(html)) {
      return { ok: false, detail: `page does not contain ${String(expect.contains)}` };
    }
  }

  if (expect.minText !== undefined) {
    const len = bodyText(html).length;
    if (len < expect.minText) {
      return { ok: false, detail: `expected >= ${expect.minText} chars of text, found ${len}` };
    }
  }

  return { ok: true };
}

/**
 * Run every detector. An empty array means the cheap tier is believed.
 */
export function detect(probe: Probe, opts: DetectOptions = {}): Signal[] {
  // 7. Transport failure. Nothing else can be judged, so it is the only signal.
  if (probe.error) {
    return [{ name: "transport", detail: probe.error }];
  }

  const out: Signal[] = [];
  const html = probe.html ?? "";
  const htmlLike = isHtmlLike(probe.contentType, html);
  const text = htmlLike ? bodyText(html) : html.trim();

  // 1. Hard block status.
  if (BLOCK_STATUSES.has(probe.status)) {
    out.push({ name: "blocked", detail: `HTTP ${probe.status}` });
  }

  if (probe.status >= 500 && probe.status < 600) {
    out.push({ name: "server_error", detail: `HTTP ${probe.status}` });
  }

  // 2. Challenge interstitial.
  for (const [re, why] of CHALLENGE_STRONG) {
    if (re.test(html)) {
      out.push({ name: "challenge", detail: why });
      break;
    }
  }
  if (!out.some((s) => s.name === "challenge") && text.length < CHALLENGE_WEAK_MAX_TEXT) {
    for (const [re, why] of CHALLENGE_WEAK) {
      if (re.test(html)) {
        out.push({ name: "challenge", detail: why });
        break;
      }
    }
  }

  // 3. Empty JavaScript shell: no text, and evidence that content arrives later.
  if (htmlLike && text.length < EMPTY_TEXT_CHARS) {
    if (hasEmptyAppRoot(html)) {
      out.push({ name: "js_shell", detail: `empty app root, only ${text.length} chars of text` });
    } else if (hasModuleScript(html)) {
      out.push({ name: "js_shell", detail: `module script and only ${text.length} chars of text` });
    }
  }

  // 4. Auth wall: the redirect chain ended at a sign-in page, or the page is
  //    small and its main feature is a password box.
  const chain = probe.redirects ?? [];
  const landedOnAuth = AUTH_PATH.test(safePath(probe.url));
  const redirectedToAuth = chain.length > 1 && landedOnAuth;
  if (redirectedToAuth) {
    out.push({ name: "auth_wall", detail: `redirected to ${probe.url}` });
  } else if (htmlLike && hasPasswordInput(html) && text.length < AUTH_WALL_MAX_TEXT) {
    out.push({ name: "auth_wall", detail: `password input on a ${text.length} char page` });
  } else if (landedOnAuth && htmlLike && hasPasswordInput(html)) {
    out.push({ name: "auth_wall", detail: `sign-in path with a password input: ${probe.url}` });
  }

  // 6. Suspicious shrinkage against the same path and engine.
  if (opts.medianBytes && opts.medianBytes > 0 && probe.bytes < opts.medianBytes * SHRINKAGE_RATIO) {
    out.push({
      name: "shrinkage",
      detail: `${probe.bytes} bytes vs a learned ${opts.medianBytes}, under ${Math.round(SHRINKAGE_RATIO * 100)}%`,
    });
  }

  // 5. The caller's own definition of an answer. The silent-zero detector.
  const exp = evaluateExpectation(html, opts.expect);
  if (!exp.ok) {
    out.push({ name: "expect_unmet", detail: exp.detail });
  }

  return out;
}

function safePath(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}
