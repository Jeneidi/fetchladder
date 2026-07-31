/**
 * Minimal HTML introspection. No DOM, no parser dependency.
 *
 * ponytail: these are regex readers, not a parser. They only have to answer
 * "is this page a lie", which is a coarse question. If a real DOM is ever
 * needed (nested selector extraction), that is the point to add a parser.
 */

const ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  "#39": "'",
  "#x27": "'",
  "#160": " ",
};

function decodeEntities(s: string): string {
  return s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (whole, name: string) => {
    const direct = ENTITIES[name] ?? ENTITIES[name.toLowerCase()];
    if (direct !== undefined) return direct;
    const num = /^#x/i.test(name)
      ? parseInt(name.slice(2), 16)
      : /^#/.test(name)
        ? parseInt(name.slice(1), 10)
        : NaN;
    return Number.isFinite(num) ? String.fromCodePoint(num) : whole;
  });
}

/** Everything inside <body>, or the whole document if there is no body tag. */
export function bodyHtml(html: string): string {
  const m = /<body[^>]*>([\s\S]*?)<\/body>/i.exec(html);
  return m?.[1] ?? html;
}

/** Visible-ish text: scripts, styles and tags removed, whitespace collapsed. */
export function bodyText(html: string): string {
  return decodeEntities(
    bodyHtml(html)
      .replace(/<!--[\s\S]*?-->/g, " ")
      .replace(/<(script|style|noscript|template|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  )
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Every href value in the document, in source order.
 *
 * Script and style bodies are stripped first. Without that, a URL sitting in a
 * string literal inside an inline bundle counts as a link, and an unrendered
 * shell can satisfy a caller's minLinks without rendering anything. That is a
 * false negative in the one direction this library must never fail: it would
 * let a lie pass as an answer.
 */
export function links(html: string): string[] {
  const markup = html.replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1>/gi, " ");
  return [...markup.matchAll(/<a\b[^>]*?\shref\s*=\s*("([^"]*)"|'([^']*)'|([^\s"'>]+))/gi)].map(
    (m) => decodeEntities(m[2] ?? m[3] ?? m[4] ?? ""),
  );
}

export function hasModuleScript(html: string): boolean {
  return /<script\b[^>]*\btype\s*=\s*["']?module["']?/i.test(html);
}

/**
 * A known single-page-app mount point that is present but empty:
 * `<div id="content"></div>` or the self-closing `<div id="content" />`.
 */
export function hasEmptyAppRoot(html: string): boolean {
  const roots = "root|app|__next|__nuxt|content|main-content|application";
  const paired = new RegExp(
    `<(div|main|section|body)\\b[^>]*\\bid\\s*=\\s*["']?(?:${roots})["']?[^>]*>\\s*(?:<!--[\\s\\S]*?-->\\s*)*</\\1\\s*>`,
    "i",
  );
  const selfClosing = new RegExp(
    `<(?:div|main|section)\\b[^>]*\\bid\\s*=\\s*["']?(?:${roots})["']?[^>]*/\\s*>`,
    "i",
  );
  const ngApp = /<[a-z]+\b[^>]*\bng-app\b[^>]*>\s*<\/[a-z]+\s*>/i;
  return paired.test(html) || selfClosing.test(html) || ngApp.test(html);
}

export function hasPasswordInput(html: string): boolean {
  return /<input\b[^>]*\btype\s*=\s*["']?password\b/i.test(html);
}

export function isHtmlLike(contentType: string | undefined, body: string): boolean {
  if (contentType) {
    const ct = contentType.toLowerCase();
    if (ct.includes("json") || ct.includes("xml") || ct.startsWith("text/plain")) return false;
    if (ct.includes("html")) return true;
  }
  return /<\s*(html|body|div|head|!doctype)\b/i.test(body);
}
