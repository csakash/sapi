/**
 * Builds the docs (site/public/docs/) from the page bodies in site/docs/. Every page shares one
 * layout: the sky header, the side menu, previous and next links and the footer.
 *
 *   bun site/build-docs.ts
 *
 * test/unit/site.test.ts fails when the built pages are out of date, so run this after editing a
 * page. The pages are static HTML: no scripts, nothing loaded from elsewhere.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const SITE = import.meta.dir;
const OUT = join(SITE, "public", "docs");

export type Page = { slug: string; group: string; title: string; lede: string };

export const PAGES: readonly Page[] = [
  {
    slug: "",
    group: "Start",
    title: "Getting started",
    lede: "From nothing to your first app running on the AI plan you already pay for.",
  },
  {
    slug: "connect",
    group: "Start",
    title: "Connect your apps",
    lede: "Two settings in your app, and it runs on your subscription. Examples for every supported SDK.",
  },
  {
    slug: "models",
    group: "Start",
    title: "Models and endpoints",
    lede: "The model names your apps can ask for, and the addresses SAPI answers on.",
  },
  {
    slug: "keys",
    group: "Use",
    title: "Apps, keys and limits",
    lede: "One key per app, daily budgets, and switches that pause anything at once.",
  },
  {
    slug: "dashboard",
    group: "Use",
    title: "The dashboard",
    lede: "See your plan's limits, every request, your keys and alerts, in your browser.",
  },
  {
    slug: "chatgpt",
    group: "Use",
    title: "ChatGPT",
    lede: "Add your ChatGPT plan next to Claude, on your Mac or on a server.",
  },
  {
    slug: "linux",
    group: "Use",
    title: "Linux and servers",
    lede: "Run SAPI on a Linux machine or a virtual server, and reach it from your laptop.",
  },
  {
    slug: "commands",
    group: "Reference",
    title: "Commands",
    lede: "Everything the sapi command can do, on one page.",
  },
  {
    slug: "troubleshooting",
    group: "Reference",
    title: "Troubleshooting",
    lede: "What each error means and how to fix it.",
  },
  {
    slug: "security",
    group: "Reference",
    title: "Privacy and security",
    lede: "What SAPI keeps, what it never touches, and how to use it fairly.",
  },
];

const href = (p: Page) => (p.slug ? `/docs/${p.slug}/` : "/docs/");
const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** A row of clouds with warm, lit edges, sitting on the bottom of the sky header. */
function cloudStrip(): string {
  const bumps: Array<[number, number, number]> = [];
  for (let i = 0; i <= 16; i++) {
    const x = i * 92 - 20;
    const r = 46 + ((i * 37) % 5) * 7;
    bumps.push([x, 118 - (i % 3) * 8, r]);
  }
  const c = (dx: number, dy: number, k: number) =>
    bumps
      .map(
        ([x, y, r]) =>
          `<circle cx="${Math.round(x + dx * r)}" cy="${Math.round(y + dy * r)}" r="${Math.round(k * r)}"></circle>`,
      )
      .join("");
  return (
    '<svg class="clouds" aria-hidden="true" viewBox="0 0 1440 140" preserveAspectRatio="xMidYMax slice">' +
    `<g fill="#E58BB7">${c(0.08, 0.14, 1)}</g>` +
    `<g fill="#F9C79A">${c(-0.06, -0.08, 1)}</g>` +
    `<g fill="#F2A7CB">${c(0.05, 0.06, 0.94)}</g>` +
    "</svg>"
  );
}

function sideMenu(current: Page): string {
  const groups = [...new Set(PAGES.map((p) => p.group))];
  return groups
    .map((g) => {
      const items = PAGES.filter((p) => p.group === g)
        .map((p) => {
          const here = p === current ? ' aria-current="page"' : "";
          return `<li><a href="${href(p)}"${here}>${esc(p.title)}</a></li>`;
        })
        .join("");
      return `<p class="group">${esc(g)}</p><ul>${items}</ul>`;
    })
    .join("\n      ");
}

function pager(i: number): string {
  const prev = PAGES[i - 1];
  const next = PAGES[i + 1];
  const a = (p: Page | undefined, label: string, cls: string) =>
    p ? `<a class="${cls}" href="${href(p)}"><span>${label}</span>${esc(p.title)}</a>` : "<span></span>";
  return `<nav class="pager" aria-label="Previous and next page">${a(prev, "Previous", "prev")}${a(next, "Next", "next")}</nav>`;
}

export function renderPage(i: number, body: string): string {
  const p = PAGES[i]!;
  const canonical = `https://sapi.motiontic.com${href(p)}`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(p.title)} · SAPI docs</title>
<meta name="description" content="${esc(p.lede)}">
<meta name="theme-color" content="#0F6FAE">
<link rel="canonical" href="${canonical}">
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/fonts.css">
<link rel="stylesheet" href="/docs/docs.css">
</head>
<body>
<a class="skip" href="#content">Skip to the content</a>
<header class="sky">
  <nav class="topnav" aria-label="Site">
    <a class="brand" href="/">sapi</a>
    <span class="links"><a href="/">Home</a><a href="/docs/" aria-current="page">Docs</a><a href="/demo/">Demo</a><a href="https://github.com/csakash/sapi">GitHub</a></span>
  </nav>
  <div class="intro">
    <p class="kicker">docs · ${esc(p.group.toLowerCase())}</p>
    <h1>${esc(p.title)}</h1>
    <p class="lede">${esc(p.lede)}</p>
  </div>
  ${cloudStrip()}
</header>
<div class="layout">
  <nav class="side" aria-label="Docs">
      ${sideMenu(p)}
  </nav>
  <main id="content" class="doc">
${body.trim()}
    ${pager(i)}
  </main>
</div>
<footer class="foot">
  <span class="brand">sapi</span>
  <p>Subscription API. Free and open source under the Apache 2.0 license. Not affiliated with Anthropic or OpenAI; their names only describe compatibility.</p>
  <span class="links"><a href="/">Home</a><a href="/demo/">Demo</a><a href="https://github.com/csakash/sapi">GitHub</a><a href="https://github.com/csakash/sapi/blob/main/SECURITY.md">Security</a></span>
</footer>
</body>
</html>
`;
}

/** Every built page: its path under site/public/docs/ and its HTML. */
export function buildDocs(): Record<string, string> {
  const out: Record<string, string> = {};
  PAGES.forEach((p, i) => {
    const body = readFileSync(join(SITE, "docs", `${p.slug || "index"}.html`), "utf8");
    out[p.slug ? `${p.slug}/index.html` : "index.html"] = renderPage(i, body);
  });
  return out;
}

if (import.meta.main) {
  for (const [path, html] of Object.entries(buildDocs())) {
    const file = join(OUT, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, html);
  }
  console.log(`wrote ${PAGES.length} docs pages to site/public/docs/`);
}
