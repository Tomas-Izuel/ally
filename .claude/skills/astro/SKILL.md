---
name: astro
description: Building performant, SEO-strong Astro sites (the apps/landing marketing surface). Use when creating or editing .astro files, content collections, islands / client directives, image optimization, SEO/meta/sitemap, or configuring the Astro node adapter for Docker/AWS deploy. Astro v6.
---

# Astro (apps/landing)

`apps/landing` is an **Astro** marketing/landing surface. Astro's model is the opposite of a React SPA: **zero JavaScript by default**, HTML rendered at build time, and interactivity added only as small "islands." Do not carry Next.js/SPA habits over — reach for an island only when something genuinely needs to run in the browser.

Current major is **Astro v6** (requires **Node ≥ 22.12** — the repo pins Node ≥24, so fine). Confirm current APIs via Context7 (`/withastro/docs`) before relying on anything version-sensitive.

## Islands & hydration — the core discipline

1. **Default to zero-JS.** `.astro` components render to static HTML with no client runtime. Only introduce a framework island (React, etc.) when you need real interactivity.
2. **Hydrate the minimum.** Add a `client:*` directive only to the interactive island itself — never to static content, never wrap a whole page or layout in one island.
3. **Pick the right directive:**
   - `client:visible` — below-the-fold / heavy widgets (carousels, maps, anything off-screen).
   - `client:idle` — low-priority chrome that can wait for the main thread to settle.
   - `client:load` — only for immediately-needed, above-the-fold interactivity.
   - `client:media="(...)"` — UI that's only interactive at certain breakpoints.
4. **Avoid `client:only="react"`** unless the component truly can't SSR — it skips the server render, hurts LCP/SEO, and forces you to name the framework.

## Rendering mode

5. A landing site is **static by default** (`output: 'static'`). Only add an adapter + server rendering if a page genuinely needs on-demand/SSR.
6. If you do go server mode, keep marketing pages prerendered: `export const prerender = true` per static page (and `export const prerender = false` to opt a single page into SSR). Prerender as much as possible.

## Content collections

7. Use content collections for any structured/marketing content (posts, case studies, changelog). Define in **`src/content.config.ts`** with a `glob()`/`file()` loader plus a **Zod `schema`** for build-time validation and typed queries. (This overlaps the `zod` skill — schemas here validate frontmatter.)
8. Type components with `CollectionEntry<'blog'>` from `astro:content` so props stay in sync with the schema. Use `z.coerce.date()` for frontmatter dates.
9. `Astro.glob()` was **removed in v6** — use `import.meta.glob('./posts/*.md', { eager: true })` then `Object.values(...)`, or (preferred) content collections.

## Images & assets

10. Always use `<Image />` / `<Picture />` from `astro:assets` — never a raw `<img>`. Astro auto-generates `width`/`height`, `loading="lazy"`, `decoding="async"`, and hashed optimized files.
11. Add `priority` to the hero/above-the-fold image (eager load + high `fetchpriority` → better LCP). Use `<Picture formats={['avif','webp']}>` for modern formats.

## SEO

12. Set `site` (and `base`/`trailingSlash` if needed) in `astro.config.mjs` — required for correct canonical URLs and sitemaps.
13. Build canonical + OG URLs with `new URL(Astro.url.pathname, Astro.site)` in a shared layout `<head>`. Centralize `<title>` / meta / OG tags in **one SEO layout component** — don't scatter them.
14. Add SEO plumbing: `npx astro add sitemap` (`@astrojs/sitemap`, needs `site` set) and a `public/robots.txt`.

## Styling

15. Prefer Astro's scoped `<style>` blocks (auto-scoped per component). Use a global stylesheet or `is:global` sparingly. Tailwind installs via `npx astro add tailwind`. Keep design decisions aligned with the `design-system` / `frontend-design` skills.

## Deploy — Docker / AWS (not Vercel)

16. Install `@astrojs/node`, set `output: 'server'`, `adapter: node({ mode: 'standalone' })`, `server: { host: true }`.
17. Run the built server with `node ./dist/server/entry.mjs`, env `HOST=0.0.0.0 PORT=4321`, `EXPOSE 4321` in the Dockerfile. **No Vercel adapter** — this ships as a container to AWS like the rest of the monorepo.
18. In the pnpm monorepo: `pnpm install --frozen-lockfile` then build the `apps/landing` workspace; base the image on Node ≥22.12 (match `.nvmrc`).

> If the landing stays fully static, you can skip the node adapter and serve `dist/` from any static host/container — choose static unless a page needs the server.
