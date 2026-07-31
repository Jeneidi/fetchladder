/**
 * robots.txt, respected by default.
 *
 * Roughly RFC 9309: longest matching rule wins, allow wins a tie, `*` and `$`
 * are honoured, and a group naming our product token beats the `*` group.
 * An unreachable or non-2xx robots.txt is treated as "allowed", which is what
 * every mainstream fetcher does in practice.
 */

import { DEFAULT_USER_AGENT, PRODUCT_TOKEN } from "./http.js";

export interface Rule {
  allow: boolean;
  pattern: string;
}

/** Parse robots.txt and return the rules that apply to `token`. */
export function parseRobots(text: string, token = PRODUCT_TOKEN): Rule[] {
  const groups = new Map<string, Rule[]>();
  let currentAgents: string[] = [];
  let expectingAgents = false;

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    const idx = line.indexOf(":");
    if (idx === -1) continue;
    const field = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();

    if (field === "user-agent") {
      if (!expectingAgents) {
        currentAgents = [];
        expectingAgents = true;
      }
      currentAgents.push(value.toLowerCase());
      continue;
    }

    if (field === "allow" || field === "disallow") {
      expectingAgents = false;
      if (currentAgents.length === 0) continue;
      for (const agent of currentAgents) {
        const rules = groups.get(agent) ?? [];
        // An empty Disallow value means "nothing is disallowed": skip it.
        if (value !== "") rules.push({ allow: field === "allow", pattern: value });
        groups.set(agent, rules);
      }
    }
  }

  const lowered = token.toLowerCase();
  for (const [agent, rules] of groups) {
    if (agent !== "*" && lowered.includes(agent)) return rules;
  }
  return groups.get("*") ?? [];
}

function patternToRegExp(pattern: string): RegExp {
  let out = "";
  for (const ch of pattern) {
    if (ch === "*") out += ".*";
    else if (ch === "$") out += "$";
    else out += ch.replace(/[.+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp("^" + out);
}

/** Longest match wins, allow wins ties. */
export function robotsAllowsPath(rules: Rule[], path: string): boolean {
  let best: Rule | undefined;
  let bestLen = -1;
  for (const rule of rules) {
    if (!patternToRegExp(rule.pattern).test(path)) continue;
    const len = rule.pattern.replace(/[*$]/g, "").length;
    if (len > bestLen || (len === bestLen && rule.allow)) {
      best = rule;
      bestLen = len;
    }
  }
  return best ? best.allow : true;
}

const cache = new Map<string, Rule[]>();

export interface RobotsOptions {
  userAgent?: string;
  timeoutMs?: number;
  token?: string;
}

/** Fetch (and memoise) robots.txt for the origin, then judge the path. */
export async function robotsAllows(url: string, opts: RobotsOptions = {}): Promise<boolean> {
  const target = new URL(url);
  const origin = target.origin;

  let rules = cache.get(origin);
  if (!rules) {
    rules = [];
    try {
      const res = await fetch(new URL("/robots.txt", origin), {
        redirect: "follow",
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
        headers: { "user-agent": opts.userAgent ?? DEFAULT_USER_AGENT, accept: "text/plain,*/*;q=0.8" },
      });
      if (res.ok) rules = parseRobots(await res.text(), opts.token ?? PRODUCT_TOKEN);
    } catch {
      // Unreachable robots.txt is not a prohibition.
    }
    cache.set(origin, rules);
  }

  return robotsAllowsPath(rules, target.pathname + target.search);
}

/** Test seam: forget every memoised robots.txt. */
export function resetRobotsCache(): void {
  cache.clear();
}
