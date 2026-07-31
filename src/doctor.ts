/**
 * What is on this machine, and what each missing piece costs you.
 *
 * A missing backend must say precisely what capability is lost, so the tool
 * reads as honest rather than broken.
 */

import { readFileSync } from "node:fs";
import { platform } from "node:os";

import { SiteCache, cachePath } from "./cache.js";
import { chromeVersion, findChrome } from "./cdp/launch.js";

export interface BackendReport {
  id: string;
  status: "ok" | "absent";
  detail: string;
  /** What you cannot do while this is missing. */
  unlocks?: string[];
  /** How to get it. */
  install?: string;
}

export interface DoctorReport {
  version: string;
  node: string;
  platform: string;
  backends: BackendReport[];
  cachePath: string;
  sitesLearned: number;
  /** True when at least the cheap tier works. It always does. */
  ready: boolean;
  /** True when the ladder has a rung above HTTP. */
  canEscalate: boolean;
}

export function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8")) as {
      version?: string;
    };
    return pkg.version ?? "0.0.0";
  } catch {
    return "0.0.0";
  }
}

function chromeInstallHint(): string {
  switch (platform()) {
    case "darwin":
      return "brew install --cask google-chrome (or set CHROME_PATH to any Chromium-family binary)";
    case "linux":
      return "apt-get install -y chromium (or google-chrome-stable), or set CHROME_PATH";
    case "win32":
      return "install Google Chrome or Microsoft Edge, or set CHROME_PATH";
    default:
      return "install a Chromium-family browser, or set CHROME_PATH";
  }
}

export async function doctor(): Promise<DoctorReport> {
  const chrome = findChrome();
  const backends: BackendReport[] = [
    { id: "http", status: "ok", detail: "built in, no setup required" },
  ];

  if (chrome) {
    const ver = chromeVersion(chrome.path);
    backends.push({
      id: "chromium",
      status: "ok",
      detail: `${ver ?? chrome.name} at ${chrome.path}`,
    });
  } else {
    backends.push({
      id: "chromium",
      status: "absent",
      detail: "no Chrome, Chromium, Edge or Brave found",
      unlocks: [
        "escalation past blocks, challenge pages, empty JS shells and auth walls",
        "JavaScript-rendered pages",
        "open(): click, fill, wait, screenshot, named sessions",
      ],
      install: chromeInstallHint(),
    });
  }

  const cache = new SiteCache();
  return {
    version: version(),
    node: process.version,
    platform: `${platform()} ${process.arch}`,
    backends,
    cachePath: cachePath(),
    sitesLearned: cache.count(),
    ready: true,
    canEscalate: chrome !== null,
  };
}

export function formatDoctor(r: DoctorReport): string {
  const lines: string[] = [];
  lines.push(`fetchladder ${r.version} (node ${r.node}, ${r.platform})`);
  lines.push("");
  for (const b of r.backends) {
    const tag = b.status === "ok" ? "[ok]     " : "[absent] ";
    lines.push(`  ${tag} ${b.id.padEnd(12)} ${b.detail}`);
    for (const [i, u] of (b.unlocks ?? []).entries()) {
      lines.push(`            ${i === 0 ? "unlocks:" : "        "} ${u}`);
    }
    if (b.install) lines.push(`            install: ${b.install}`);
  }
  lines.push("");
  lines.push(`  Cache: ${r.sitesLearned} site${r.sitesLearned === 1 ? "" : "s"} learned (${r.cachePath})`);
  lines.push("");
  lines.push(
    r.canEscalate
      ? "  Ready. Tier 0 (http) and tier 1 (chromium) available."
      : "  Ready, but the ladder has one rung. Tier 0 (http) only: a page that needs\n" +
          "  JavaScript will be reported as a failure instead of being fetched.",
  );
  return lines.join("\n");
}
