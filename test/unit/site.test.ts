/**
 * The public website in site/ (sapi.motiontic.com): it loads nothing from other servers, runs no
 * inline script, sends a strict CSP, and is served only on its custom domain.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SITE = join(import.meta.dir, "../../site");
const PUBLIC = join(SITE, "public");

function files(dir: string): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) out.push(...files(p));
    else out.push(p);
  }
  return out;
}
const all = files(PUBLIC);
const text = (ext: string): Array<[string, string]> =>
  all.filter((p) => p.endsWith(ext)).map((p) => [relative(PUBLIC, p), readFileSync(p, "utf8")]);

describe("site: nothing loads from elsewhere", () => {
  test("HTML pulls scripts, styles, fonts and images from this site only", () => {
    const pages = text(".html");
    expect(pages.length).toBeGreaterThan(2);
    for (const [name, html] of pages) {
      const loads = [
        ...html.matchAll(/<(?:script|img|source|iframe|embed|object)\b[^>]*\bsrc\s*=\s*["']([^"']+)/gi),
        ...html.matchAll(/<link\b[^>]*\bhref\s*=\s*["']([^"']+)/gi),
      ]
        .map((m) => m[1]!)
        .filter((u) => !u.startsWith("https://sapi.motiontic.com/")); // the canonical link names this site
      for (const u of loads) expect({ name, u }).toEqual({ name, u: expect.stringMatching(/^\/(?!\/)/) });
    }
  });

  test("no inline script anywhere; the demo's script is a file", () => {
    for (const [name, html] of text(".html")) {
      for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
        expect({ name, body: m[2]!.trim() }).toEqual({ name, body: "" });
        expect(m[1]).toMatch(/\bsrc="\/demo\/demo\.js"/);
      }
      expect(html).not.toMatch(/\son[a-z]+\s*=/i);
      expect(html).not.toMatch(/javascript:/i);
    }
  });

  test("CSS loads nothing from elsewhere", () => {
    for (const [name, css] of text(".css")) {
      expect({ name, imports: /@import/i.test(css) }).toEqual({ name, imports: false });
      for (const m of css.matchAll(/url\(\s*["']?([^"')]+)/gi))
        expect({ name, u: m[1] }).toEqual({ name, u: expect.stringMatching(/^\/fonts\/[a-z0-9-]+\.woff2$/) });
    }
  });

  test("the demo builds its page from text nodes and never evaluates code", () => {
    const js = readFileSync(join(PUBLIC, "demo/demo.js"), "utf8");
    expect(js).not.toMatch(
      /innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|fetch\s*\(|XMLHttpRequest|WebSocket|sendBeacon/,
    );
  });

  test("every font file is licensed and named in fonts.css", () => {
    const fonts = all.filter((p) => p.endsWith(".woff2")).map((p) => relative(PUBLIC, p));
    const css = readFileSync(join(PUBLIC, "fonts.css"), "utf8");
    expect(fonts.length).toBeGreaterThan(0);
    for (const f of fonts) expect(css).toContain(`/${f}`);
    expect(readFileSync(join(PUBLIC, "fonts/LICENSE.txt"), "utf8")).toContain("SIL OPEN FONT LICENSE Version 1.1");
  });
});

describe("site: docs", () => {
  test("the built docs match their sources (run bun site/build-docs.ts)", async () => {
    const { buildDocs } = await import("../../site/build-docs.ts");
    for (const [path, html] of Object.entries(buildDocs())) {
      const current = readFileSync(join(PUBLIC, "docs", path), "utf8");
      if (current !== html) throw new Error(`site/public/docs/${path} is stale: run bun site/build-docs.ts`);
    }
  });

  test("every link inside the site points at a page that exists", () => {
    for (const [name, html] of text(".html")) {
      for (const m of html.matchAll(/<a\b[^>]*\bhref="(\/[^"#]*)/gi)) {
        const target = m[1]!;
        const file = target.endsWith("/") ? join(PUBLIC, target, "index.html") : join(PUBLIC, target);
        expect({ name, target, exists: all.includes(file) }).toEqual({ name, target, exists: true });
      }
    }
  });
});

describe("site: headers and hosting", () => {
  const headers = readFileSync(join(PUBLIC, "_headers"), "utf8");
  const csp = headers.match(/Content-Security-Policy:\s*(.+)/)?.[1] ?? "";

  test("a strict CSP on every page", () => {
    expect(headers).toMatch(/^\/\*\s*$/m);
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).not.toMatch(/unsafe-eval|script-src[^;]*unsafe-inline|\*|https?:/);
  });

  test("HSTS, nosniff and no framing", () => {
    expect(headers).toMatch(/Strict-Transport-Security: max-age=\d{8,}/);
    expect(headers).toContain("X-Content-Type-Options: nosniff");
    expect(headers).toContain("X-Frame-Options: DENY");
  });

  test("served only on sapi.motiontic.com, with no Worker script", () => {
    const cfg = readFileSync(join(SITE, "wrangler.jsonc"), "utf8");
    expect(cfg).toMatch(/"pattern":\s*"sapi\.motiontic\.com",\s*"custom_domain":\s*true/);
    expect(cfg).toMatch(/"workers_dev":\s*false/);
    expect(cfg).not.toMatch(/"main"\s*:/);
  });
});
