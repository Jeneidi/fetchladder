/**
 * Find and start a Chromium-family browser.
 *
 * Chrome is DISCOVERED, never required at install time. `npm i fetchladder`
 * downloads nothing. Tier 0 works immediately, tier 1 works if the machine
 * already has a Chromium-family browser, which most machines do.
 */

import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, platform } from "node:os";
import { join } from "node:path";

import { tempProfileDir } from "../cache.js";

export interface ChromeInfo {
  path: string;
  name: string;
}

function macCandidates(): Array<[string, string]> {
  const apps: Array<[string, string]> = [
    ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "Google Chrome"],
    ["/Applications/Chromium.app/Contents/MacOS/Chromium", "Chromium"],
    ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge", "Microsoft Edge"],
    ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser", "Brave"],
    ["/Applications/Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary", "Chrome Canary"],
  ];
  return [...apps, ...apps.map(([p, n]): [string, string] => [join(homedir(), p), n])];
}

function windowsCandidates(): Array<[string, string]> {
  const roots = [
    process.env["PROGRAMFILES"] ?? "C:\\Program Files",
    process.env["PROGRAMFILES(X86)"] ?? "C:\\Program Files (x86)",
    process.env["LOCALAPPDATA"] ?? join(homedir(), "AppData", "Local"),
  ];
  const rel: Array<[string, string]> = [
    ["Google\\Chrome\\Application\\chrome.exe", "Google Chrome"],
    ["Microsoft\\Edge\\Application\\msedge.exe", "Microsoft Edge"],
    ["Chromium\\Application\\chrome.exe", "Chromium"],
    ["BraveSoftware\\Brave-Browser\\Application\\brave.exe", "Brave"],
  ];
  return roots.flatMap((root) => rel.map(([r, n]): [string, string] => [join(root, r), n]));
}

function linuxCandidates(): Array<[string, string]> {
  const names: Array<[string, string]> = [
    ["google-chrome-stable", "Google Chrome"],
    ["google-chrome", "Google Chrome"],
    ["chromium", "Chromium"],
    ["chromium-browser", "Chromium"],
    ["microsoft-edge", "Microsoft Edge"],
    ["brave-browser", "Brave"],
  ];
  const found: Array<[string, string]> = [];
  for (const [bin, label] of names) {
    found.push([join("/usr/bin", bin), label]);
    found.push([join("/usr/local/bin", bin), label]);
    found.push([join("/snap/bin", bin), label]);
    try {
      const which = execFileSync("which", [bin], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (which) found.push([which, label]);
    } catch {
      // not on PATH
    }
  }
  return found;
}

/** First Chromium-family browser on this machine, or null. */
export function findChrome(): ChromeInfo | null {
  const explicit = process.env["CHROME_PATH"];
  if (explicit) {
    return existsSync(explicit) ? { path: explicit, name: "CHROME_PATH" } : null;
  }
  const os = platform();
  const candidates = os === "darwin" ? macCandidates() : os === "win32" ? windowsCandidates() : linuxCandidates();
  for (const [path, name] of candidates) {
    if (existsSync(path)) return { path, name };
  }
  return null;
}

/** Version string, or null if the binary will not report one. */
export function chromeVersion(path: string): string | null {
  try {
    return execFileSync(path, ["--version"], { encoding: "utf8", timeout: 5_000 }).trim() || null;
  } catch {
    return null;
  }
}

export interface LaunchOptions {
  headless?: boolean;
  /** Named profile directory, so cookies survive between runs. */
  profileDir?: string;
  timeoutMs?: number;
  chromePath?: string;
}

export interface LaunchedBrowser {
  browserWs: string;
  close(): void;
}

export class BrowserUnavailableError extends Error {
  override readonly name = "BrowserUnavailableError";
  constructor(message: string) {
    super(message);
  }
}

export async function launchChrome(opts: LaunchOptions = {}): Promise<LaunchedBrowser> {
  const chrome = opts.chromePath ? { path: opts.chromePath, name: "explicit" } : findChrome();
  if (!chrome) {
    throw new BrowserUnavailableError(
      "no Chromium-family browser found. Run `npx fetchladder doctor` to see what was checked, " +
        "or set CHROME_PATH to a Chrome, Chromium, Edge or Brave binary.",
    );
  }

  const ephemeral = !opts.profileDir;
  const profileDir = opts.profileDir ?? tempProfileDir();
  mkdirSync(profileDir, { recursive: true });

  const args = [
    "--remote-debugging-port=0",
    `--user-data-dir=${profileDir}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-networking",
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-sync",
    "--disable-extensions",
    "--disable-default-apps",
    "--mute-audio",
    "--hide-scrollbars",
    // Containers usually give /dev/shm too little space for Chrome's default.
    "--disable-dev-shm-usage",
    "about:blank",
  ];
  if (opts.headless !== false) args.unshift("--headless=new");
  // Chrome refuses to start its sandbox as root, which is how CI containers run.
  if (process.getuid?.() === 0) args.push("--no-sandbox");

  const proc: ChildProcess = spawn(chrome.path, args, { stdio: ["ignore", "pipe", "pipe"] });

  const close = () => {
    try {
      proc.kill();
    } catch {
      /* already gone */
    }
    if (ephemeral) {
      try {
        rmSync(profileDir, { recursive: true, force: true });
      } catch {
        /* best effort */
      }
    }
  };

  try {
    const browserWs = await waitForEndpoint(proc, profileDir, opts.timeoutMs ?? 30_000);
    return { browserWs, close };
  } catch (err) {
    close();
    throw err;
  }
}

/**
 * Chrome announces its DevTools endpoint on stderr and also writes it to
 * DevToolsActivePort in the profile. Watch both: the file covers builds that
 * route logging elsewhere.
 */
function waitForEndpoint(proc: ChildProcess, profileDir: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let stderr = "";

    const done = (err: Error | null, ws?: string) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(ws!);
    };

    proc.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const m = /DevTools listening on (ws:\/\/\S+)/.exec(stderr);
      if (m?.[1]) done(null, m[1]);
    });

    proc.on("error", (err) => done(new BrowserUnavailableError(`could not start the browser: ${err.message}`)));
    proc.on("exit", (code) =>
      done(new BrowserUnavailableError(`browser exited early (code ${code}): ${stderr.slice(-400).trim()}`)),
    );

    const portFile = join(profileDir, "DevToolsActivePort");
    const poll = setInterval(() => {
      try {
        const [port, path] = readFileSync(portFile, "utf8").split("\n");
        if (port && path) done(null, `ws://127.0.0.1:${port.trim()}${path.trim()}`);
      } catch {
        // not written yet
      }
    }, 100);

    const timer = setTimeout(
      () => done(new BrowserUnavailableError(`browser did not expose a DevTools endpoint within ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
}
