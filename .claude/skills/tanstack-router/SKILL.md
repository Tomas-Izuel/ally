---
name: tanstack-router
description: TanStack Router (v1) patterns for the apps/web SPA — file-based routing, type-safe params & navigation, validated search-param state, loaders vs TanStack Query, beforeLoad auth guards, router context, and code-splitting. Use when adding/editing routes, navigation, search state, loaders, or guards. Complements (does not replace) the vercel-react-best-practices skill.
---

# TanStack Router (apps/web)

`apps/web` is a **Vite + React 18 SPA** on **TanStack Router v1** (with TanStack Query v5, Form, Table). This skill covers the router-specific mechanics that have real footguns; general React performance lives in `vercel-react-best-practices`, and UI/UX in the design skills.

Rules are framed by severity, mirroring TanStack's own shipped `SKILL.md` conventions. Verify current APIs via Context7 (`/tanstack/router`) when unsure.

## CRITICAL — type safety

1. **Never interpolate params into `to`.** `to={`/posts/${id}`}` is a bug. Declare dynamic segments with `$` (`/posts/$postId`) and pass values via `params={{ postId }}` — for `Link`, `useNavigate`, `Navigate`, and `router.navigate`. This preserves type safety and correct encoding.
2. **Don't hand-edit `routeTree.gen.ts`.** The Vite plugin generates the route tree from files.

## Routing structure

3. File conventions drive the tree: `__root.tsx` = root layout; `index.tsx` → `/`; `$param.tsx` = dynamic; `_pathlessLayout/` = layout with no URL segment; `$.tsx` = splat. Dot vs folder nesting are equivalent (`posts.index.tsx` ≡ `posts/index.tsx`).
4. **Prefer route-local type-safe hooks**: `Route.useParams()`, `Route.useSearch()`, `Route.useLoaderData()` — they infer from that route with no `from` needed.
5. **Narrow router-wide hooks/links with `from`**: `useNavigate({ from: Route.fullPath })`, `<Link from={Route.fullPath} …>`. Un-narrowed `<Link to=".." search={…}>` hurts inference and TS performance (HIGH mistake).

## Search params = typed, shareable state

6. Define `validateSearch` on the route to parse/coerce raw params into a typed object and own the defaults there. This is the idiomatic home for shareable UI state (page, filters, sort) — **prefer it over `useState`** for anything that should survive reload/share/back-button.
7. Update search immutably via a functional updater: `navigate({ search: (prev) => ({ ...prev, page: prev.page + 1 }) })` (same shape on `<Link search={…}>`). The router serializes arrays/objects/dates.

## Loaders vs TanStack Query

8. Router loaders have built-in SWR caching keyed on parsed pathname + `loaderDeps` (`staleTime` default 0, `gcTime` default 5 min, per-route configurable). Fine for simple data; reach for **Query** when you need a shared/global cache, mutations, or invalidation.
9. **`loaderDeps` lists only the search params the loader uses** — it's the cache key. Returning the whole `search` object over-invalidates: `loaderDeps: ({ search }) => ({ page: search.page })`.

## Auth guards

10. **Guards go in `beforeLoad`, never in components** — it runs before render, preventing any flash of protected content. Put the guard on a pathless `_authenticated.tsx` layout so all children inherit it.
11. Guard via `throw redirect({ to: '/login', search: { redirect: location.href } })`, carrying the current location for post-login return. In async guards, re-throw intentional redirects with `isRedirect(error)` so try/catch doesn't swallow them.
12. **Auth/shared state flows through router context**, not hooks: `createRootRouteWithContext<{ auth; queryClient }>()`, provide it in `createRouter({ context })`, then read `context.auth` / `context.queryClient` in `beforeLoad`/`loader`.

## Code-splitting

13. Enable `autoCodeSplitting: true` in the `tanstackRouter()` Vite plugin (which **must** be listed before `@vitejs/plugin-react`). Components split automatically; loaders stay in the main bundle. **Don't `export` the route component function** (breaks auto-splitting). For manual splitting use `.lazy.tsx` + `createLazyFileRoute`.

## The money pattern — Router + Query integration

14. Put `queryClient` in router context. In the loader, warm the cache: `context.queryClient.ensureQueryData(queryOptions(...))` (add `revalidateIfStale: true` to also refresh stale). In the component, read the **same** `queryOptions` with `useSuspenseQuery` — the loader prevents a loading flash, the component subscribes for live updates. For non-critical data, use `prefetchQuery` (not awaited) in the loader + plain `useQuery` in the component.

> Form validation and API-contract schemas belong to the `zod` skill; API calls go through `apps/web/src/api/` + TanStack Query, never ad-hoc `fetch`.
