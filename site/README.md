# The sapi website

The static site at **https://sapi.motiontic.com**: the landing page (`public/index.html`) and a
clickable dashboard demo with sample data (`public/demo/`). The real dashboard is part of sapi itself
and only ever runs on the user's own computer (127.0.0.1); the demo is a copy of its design with fake
data, so nothing on this site talks to anyone's gateway.

## What's here

| Path | What it is |
|---|---|
| `public/index.html` | The landing page |
| `public/demo/` | The dashboard demo: `index.html`, `demo.css`, `demo.js` (fake data, built from text nodes) |
| `docs/*.html` → `public/docs/` | The docs. Edit the page bodies in `docs/`, then run `bun site/build-docs.ts`; it wraps each in the shared layout (sky header, side menu, footer). `public/docs/docs.css` is their stylesheet |
| `public/fonts/` | Fraunces, Red Hat Display and Caveat, served from this site (SIL Open Font License 1.1, see `LICENSE.txt`) |
| `public/_headers` | Security headers: a strict Content-Security-Policy (scripts and fonts from this site only), HSTS, no framing |
| `public/404.html`, `favicon.svg`, `robots.txt` | The rest |
| `wrangler.jsonc` | Cloudflare Workers static-assets config, with `sapi.motiontic.com` as its custom domain |

Rules, checked by `test/unit/site.test.ts` (part of `bun run ci`):

- **Nothing loads from elsewhere:** no remote scripts, stylesheets, fonts or images, no analytics.
- **No inline scripts:** the only script is `/demo/demo.js`, and it never parses HTML.
- **The docs are built and linked:** the built pages match their sources, and every link inside the site
  points at a page that exists.
- **Plain, honest words:** say what works today; keep "not affiliated with Anthropic or OpenAI".

The designs live on the Intraface boards "sapi landing page" and "sapi dashboard: light theme".

## Deploy

```bash
cd site && wrangler deploy
```

This needs Wrangler 4, signed in (`wrangler login`) to the Cloudflare account that holds
motiontic.com. The custom domain creates its own DNS record and certificate. Nothing else is
deployed: there is no build step.

To look at it locally first: `cd site && wrangler dev`, then open the address it prints.
