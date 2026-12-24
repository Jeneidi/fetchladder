/**
 * Tier 1. A real browser page over CDP.
 *
 * Honest scope, repeated in the README: this is not a Playwright replacement.
 * It navigates, waits, reads, clicks, fills, screenshots and persists cookies.
 * It does NOT do out-of-process iframe traversal, shadow DOM piercing,
 * download interception, or actionability auto-retry. Clicks are dispatched
 * through the element, not as trusted input events.
 */

import { writeFileSync } from "node:fs";

import { checkDomain, DomainNotAllowedError } from "../errors.js";
import { bodyText } from "../html.js";
import { evaluateExpectation, type Expectation, type Probe } from "../signals.js";
import { Cdp, CdpError } from "./client.js";
import { launchChrome, type LaunchOptions } from "./launch.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Below this much text a page has probably not finished rendering. */
const RENDERED_TEXT_CHARS = 200;

export interface GotoOptions {
  expect?: Expectation;
  /** Hard ceiling for the navigation itself. */
  timeoutMs?: number;
  /** How long to keep re-reading the DOM while it is still an empty shell. */
  settleMs?: number;
}

export interface WaitForOptions {
  url?: RegExp | string;
  text?: RegExp | string;
  selector?: string;
  timeoutMs?: number;
}

export interface SessionOptions extends LaunchOptions {
  /** Named session: cookies persist between runs under this name. */
  session?: string;
  allowDomains?: string[];
}

interface DocumentResponse {
  status: number;
  url: string;
  contentType?: string;
}

export class Session {
  private cdp: Cdp;
  private sessionId: string;
  private closeBrowser: () => void;
  private mainFrameId = "";
  private chain: string[] = [];
  private lastDocument: DocumentResponse | undefined;
  private closed = false;
  private blockedNavigation?: DomainNotAllowedError;

  private constructor(cdp: Cdp, sessionId: string, closeBrowser: () => void) {
    this.cdp = cdp;
    this.sessionId = sessionId;
    this.closeBrowser = closeBrowser;
  }

  static async start(opts: SessionOptions = {}): Promise<Session> {
    const browser = await launchChrome(opts);
    let cdp: Cdp;
    try {
      cdp = await Cdp.connect(browser.browserWs);
    } catch (err) {
      browser.close();
      throw err;
    }

    try {
      const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", {
        targetId,
        flatten: true,
      });
      const session = new Session(cdp, sessionId, browser.close);
      await session.init(opts.allowDomains);
      return session;
    } catch (err) {
      cdp.close();
      browser.close();
      throw err;
    }
  }

  private async init(allowDomains?: string[]): Promise<void> {
    await this.send("Page.enable");
    await this.send("Runtime.enable");
    await this.send("Network.enable");

    const tree = await this.send<{ frameTree: { frame: { id: string } } }>("Page.getFrameTree");
    this.mainFrameId = tree.frameTree.frame.id;

    if (allowDomains) {
      // Network events only observe requests. Fetch pauses each hop before it leaves.
      this.cdp.on("Fetch.requestPaused", ({ requestId, request, resourceType, frameId }) => {
        try {
          checkDomain(new URL((request as { url: string }).url), allowDomains);
        } catch (err) {
          if (resourceType === "Document" && frameId === this.mainFrameId && err instanceof DomainNotAllowedError) {
            this.blockedNavigation = err;
          }
          void this.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }).catch(() => {});
          return;
        }
        void this.send("Fetch.continueRequest", { requestId }).catch(() => {});
      });
      await this.send("Fetch.enable");
    }

    this.cdp.on("Network.requestWillBeSent", (params) => {
      if (params["frameId"] !== this.mainFrameId || params["type"] !== "Document") return;
      const req = params["request"] as { url?: string } | undefined;
      if (req?.url) this.chain.push(req.url);
    });

    this.cdp.on("Network.responseReceived", (params) => {
      if (params["frameId"] !== this.mainFrameId || params["type"] !== "Document") return;
      const res = params["response"] as { status?: number; url?: string; headers?: Record<string, string> } | undefined;
      if (!res) return;
      this.lastDocument = {
        status: res.status ?? 0,
        url: res.url ?? "",
        contentType: res.headers?.["content-type"] ?? res.headers?.["Content-Type"],
      };
    });
  }

  private send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.sessionId);
  }

  /** Evaluate an expression in the page and return its value. */
  async evaluate<T = unknown>(expression: string): Promise<T> {
    const res = await this.send<{
      result?: { value?: T };
      exceptionDetails?: { exception?: { description?: string }; text?: string };
    }>("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (res.exceptionDetails) {
      throw new CdpError(res.exceptionDetails.exception?.description ?? res.exceptionDetails.text ?? "evaluate failed");
    }
    return res.result?.value as T;
  }

  async html(): Promise<string> {
    return (await this.evaluate<string>("document.documentElement.outerHTML")) ?? "";
  }

  async text(): Promise<string> {
    return bodyText(await this.html());
  }

  async url(): Promise<string> {
    return (await this.evaluate<string>("location.href")) ?? "";
  }

  async goto(url: string, opts: GotoOptions = {}): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const settleMs = opts.settleMs ?? 5_000;
    this.chain = [];
    this.blockedNavigation = undefined;
    this.lastDocument = undefined;

    const loaded = this.cdp
      .once("Page.loadEventFired", timeoutMs)
      .catch(() => undefined); // a page that never fires load is still readable

    const nav = await this.send<{ errorText?: string }>("Page.navigate", { url, frameId: this.mainFrameId });
    if (this.blockedNavigation) throw this.blockedNavigation;
    if (nav.errorText) throw new CdpError(`navigation failed: ${nav.errorText}`);
    await loaded;

    // Keep re-reading while the DOM still looks like an unrendered shell, or
    // while the caller's expectation is unmet. This is what makes a slow app
    // hydrate before it gets judged, instead of guessing at a fixed sleep.
    const deadline = Date.now() + settleMs;
    for (;;) {
      const html = await this.html();
      if (this.blockedNavigation) throw this.blockedNavigation;
      const rendered = bodyText(html).length >= RENDERED_TEXT_CHARS;
      if (rendered && evaluateExpectation(html, opts.expect).ok) return;
      if (Date.now() >= deadline) return;
      await sleep(250);
    }
  }

  /** Snapshot the current page in the shape the detectors consume. */
  async probe(): Promise<Probe> {
    const html = await this.html();
    const current = await this.url();
    if (this.blockedNavigation) throw this.blockedNavigation;
    const doc = this.lastDocument;
    const redirects = this.chain.length ? [...this.chain] : [current];
    const probe: Probe = {
      url: current || doc?.url || "",
      status: doc?.status ?? 200,
      html,
      bytes: Buffer.byteLength(html),
      redirects,
    };
    if (doc?.contentType) probe.contentType = doc.contentType;
    return probe;
  }

  async click(selector: string): Promise<void> {
    const ok = await this.evaluate<boolean>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        el.scrollIntoView({ block: "center" });
        el.click();
        return true; })()`,
    );
    if (!ok) throw new CdpError(`click: no element matched ${selector}`);
  }

  /** Type a value into an input. The caller supplies the string: see the credential note in the README. */
  async fill(selector: string, value: string): Promise<void> {
    const ok = await this.evaluate<boolean>(
      `(() => { const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return false;
        const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
        el.focus();
        if (setter) setter.call(el, ${JSON.stringify(value)}); else el.value = ${JSON.stringify(value)};
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return true; })()`,
    );
    if (!ok) throw new CdpError(`fill: no element matched ${selector}`);
  }

  async waitFor(opts: WaitForOptions): Promise<void> {
    const timeoutMs = opts.timeoutMs ?? 15_000;
    const deadline = Date.now() + timeoutMs;
    const asRe = (v: RegExp | string) => (typeof v === "string" ? new RegExp(v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i") : v);

    for (;;) {
      if (opts.url && asRe(opts.url).test(await this.url())) return;
      if (opts.text && asRe(opts.text).test(await this.text())) return;
      if (opts.selector) {
        const found = await this.evaluate<boolean>(
          `!!document.querySelector(${JSON.stringify(opts.selector)})`,
        );
        if (found) return;
      }
      if (Date.now() >= deadline) {
        throw new CdpError(`waitFor timed out after ${timeoutMs}ms: ${JSON.stringify(opts)}`);
      }
      await sleep(200);
    }
  }

  async screenshot(path: string, fullPage = false): Promise<string> {
    const res = await this.send<{ data: string }>("Page.captureScreenshot", {
      format: "png",
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    });
    writeFileSync(path, Buffer.from(res.data, "base64"));
    return path;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    try {
      await this.send("Page.close");
    } catch {
      /* the target may already be gone */
    }
    this.cdp.close();
    this.closeBrowser();
  }
}

/** One-shot browser fetch: start, navigate, probe, close. */
export async function browserProbe(
  url: string,
  opts: GotoOptions & SessionOptions = {},
): Promise<Probe> {
  const session = await Session.start(opts);
  try {
    await session.goto(url, opts);
    return await session.probe();
  } finally {
    await session.close();
  }
}
