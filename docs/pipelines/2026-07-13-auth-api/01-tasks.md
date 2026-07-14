# ally — AUTH (API-side): desglose de tareas atómicas

> Documento hermano de [`00-architecture.md`](./00-architecture.md). Consumido por `backend-engineer`.
> **Rev 2** — login **social OAuth (Google + Notion)**, sin email+password. Cambios marcados **[Rev 2]**.
> Reglas (CLAUDE.md): **un cambio coherente por tarea**, **pocos archivos**, **diff revisable a ojo**,
> **test-first (`bun test`)**, explicar qué y por qué. Migraciones: `generate → review .sql → commit →
> migrate`; **`push` prohibido**.
> **Lane única: `backend` / `shared`.** Nada de `apps/web`. **Sin trabajo de AI/ML** → no requiere `ai-advisor`.

**Orden estrictamente secuencial — una tarea por vez (modus operandi).** Nada de paralelismo: cada tarea
empieza recién cuando la anterior está implementada, testeada y revisada. Aunque algunas tareas serían
técnicamente paralelizables, se hacen en cadena a propósito para que cada diff se controle de a uno.

```
T1 → T2 → T3 → T4 → T5 → T6 → T7 → T8
```

**[Rev 2] Prerrequisito externo (no es tarea de código):** registrar las apps OAuth de **Google** y
**Notion** y obtener `*_CLIENT_ID` / `*_CLIENT_SECRET`, con redirect URIs
`http://localhost:3000/api/auth/callback/{google,notion}`. Bloquea la verificación E2E real (T5/T7), no el
scaffolding. Ver preguntas abiertas 1 y 3 del arch doc.

---

### T1 — Infra local: `docker-compose` (Postgres + Redis)
- **Lane:** shared.
- **Goal:** levantar Postgres (con pgvector) y Redis localmente para que auth y `@ally/db` tengan DB.
- **Acceptance criteria:**
  - `docker compose up -d` levanta Postgres en `localhost:5432` (imagen `pgvector/pgvector:pg16`, volumen
    persistente, credenciales de dev) y Redis en `localhost:6379`.
  - `packages/db/.env` con `DATABASE_URL` al Postgres del compose conecta (smoke `bun test` de `@ally/db` o
    healthcheck).
  - `.env.example` documenta las vars; ningún secreto real commiteado.
- **Interfaces/contratos:** define DB/usuario/clave de dev usados por `DATABASE_URL`.
- **Dependencias:** ninguna (es la primera de la cadena).
- **Out of scope:** infra de prod (RDS), tuning, TLS. Redis no lo usa la auth aún.

---

### T2 — Scaffold `apps/api` (Bun + Hono v4)
- **Lane:** backend.
- **Goal:** crear la app Hono mínima (hoy `apps/api` está vacío), con entry Bun y harness de test.
- **Acceptance criteria:**
  - `apps/api/package.json` (`dev`/`test`/`typecheck`), `src/index.ts` (entry Bun: `export default { fetch,
    port }`, **sin** `@hono/node-server`), `src/app.ts`, `src/routes/health.ts`.
  - `GET /health` → `200`. Test-first: `app.request("/health")` verde con `bun test`. `pnpm dev:api` levanta.
- **Interfaces/contratos:** exporta el `app` (tipo `AppType`) para tipado end-to-end futuro.
- **Dependencias:** T1 (cadena secuencial; no arranca hasta que T1 esté revisada).
- **Out of scope:** rutas de auth, middleware de sesión, rutas de dominio. Solo esqueleto + health.

---

### T3 — [Rev 2] Package `@ally/auth`: config de better-auth con **social providers** + env
- **Lane:** backend/shared.
- **Goal:** crear el package con la instancia `betterAuth(...)` configurada para **Google + Notion**, aún
  **sin** schema cableado (bootstrap, §5 del arch doc).
- **Acceptance criteria:**
  - `packages/auth/package.json` (dep: `better-auth`, `@ally/db`, `zod`), `tsconfig.json`.
  - `src/env.ts`: **Zod fail-fast** de `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `TRUSTED_ORIGINS`,
    **`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `NOTION_CLIENT_ID`/`NOTION_CLIENT_SECRET`** (error claro si
    falta alguna).
  - `src/auth.ts`: `betterAuth({ database: drizzleAdapter(db, { provider: "pg" }) /* schema en T5 */,`
    **`socialProviders: { google: {...}, notion: {...} },`** `account: { encryptOAuthTokens: true,
    updateAccountOnSignIn: true, accountLinking: { enabled: true, trustedProviders: ["google","notion"] } },`
    `session: { expiresIn, updateAge }, secret, baseURL, trustedOrigins })`. **Sin `emailAndPassword`.**
  - `src/index.ts` exporta `auth` y `type Session = typeof auth.$Infer.Session`.
  - Test-first: `auth` se construye sin throw y expone los proveedores `google`/`notion`; `env.ts` tira con
    mensaje claro si falta una var. `.env.example` documenta todas las vars (sin valores reales).
- **Interfaces/contratos:** login **identidad-only** (scopes por defecto de Google `openid email profile`;
  Notion nativo). **D3:** este package **no** expone ni usa el token OAuth para ingesta; `getAccessToken`
  queda disponible como accesor server-side sancionado pero no se cablea a ningún connector.
- **Dependencias:** T2 (cadena secuencial). En runtime de DB el adapter es lazy, pero se hace después de T2
  para respetar el orden de a un diff por vez.
- **Out of scope:** `emailAndPassword`, verificación de email, `genericOAuth` (fallback, solo si Notion
  nativo falla), montaje en Hono, cualquier lógica de connector.

---

### T4 — Generar y migrar las tablas de auth (`user`, `session`, `account`, `verification`)
- **Lane:** shared (`@ally/db` + `@ally/auth`).
- **Goal:** materializar el schema de auth como Drizzle en `@ally/db` y aplicarlo con el pipeline reviewable.
  **Primera migración del repo.**
- **Acceptance criteria:**
  - Generación del schema con el CLI `@better-auth/cli generate` (flags reales: `--config`/`--output`,
    **no** existe `--adapter`). El CLI carga el `--config` vía `jiti` (loader Node) que **no resuelve el
    `import { SQL } from "bun"`** de `@ally/db/client.ts`, así que apuntar `--config` directo a
    `packages/auth/src/auth.ts` falla (`Cannot find module 'bun'`). Procedimiento real: generar contra un
    config temporal con un `db` inerte (idéntico salvo el cliente), y borrarlo tras generar — `generate` solo
    inspecciona las opciones estáticas del adapter, nunca ejecuta queries. Escribe `pgTable` de
    `user`/`session`/`account`/`verification` en `packages/db/src/schema/auth.ts`. **Flujo completo y
    reproducible documentado en `packages/auth/README.md`.**
  - `export * from "./auth"` en `packages/db/src/schema/index.ts`.
  - `pnpm --filter @ally/db db:generate` (drizzle-kit) → `.sql` en `migrations/`. **Review a ojo:** `user.id
    text PK`, `email unique`; **[Rev 2] `account` con `provider_id`, `account_id`, `access_token`,
    `refresh_token`, `access_token_expires_at`, FK `user_id ON DELETE CASCADE`**; `session.token unique`;
    índices. Commit del schema TS + `.sql` juntos.
  - `pnpm --filter @ally/db db:migrate` aplica; las 4 tablas existen en el Postgres de T1.
  - **`better-auth migrate` NO se usa. `drizzle-kit push` NO se usa.**
- **Interfaces/contratos:** `user.id text PK` (D2); `user_id` de dominio futuras = `text` FK. Documentar en el
  README de `@ally/auth` el flujo "cambió la config de auth → re-generar → drizzle generate → review → migrate".
- **Dependencias:** T3 (que ya arrastra T1). Usa la DB de T1 para migrar y la config de T3 que lee el CLI.
- **Out of scope:** tablas de dominio. Solo las 4 de better-auth.

---

### T5 — [Rev 2] Cablear el schema en el adapter + verificación contra DB real
- **Lane:** backend (`@ally/auth`).
- **Goal:** cerrar el bootstrap (pasar `schema` al `drizzleAdapter`) y verificar la auth contra Postgres
  **sin depender de un roundtrip OAuth real** (Google/Notion no son testeables en unit).
- **Acceptance criteria:**
  - `src/auth.ts`: `drizzleAdapter(db, { provider: "pg", schema: authSchema })` (schema importado de `@ally/db`).
  - Test de integración (`bun test` contra Postgres de T1) que **no** llama a proveedores externos:
    - **sembrar** directamente un `user` + `session` (y opcionalmente un `account` con `providerId:"google"`)
      vía el `db` client, y verificar que `auth.api.getSession({ headers })` con ese token devuelve el usuario;
    - verificar que la fila `account` sembrada expone `providerId`/`accessToken` (columnas correctas).
    - Limpieza tras el test.
  - *(El flujo OAuth real Google/Notion se valida manual/E2E tras registrar las apps — no en unit tests.)*
- **Interfaces/contratos:** `auth.api.getSession` operativo; sesión como cookie `httpOnly`; `account` con
  tokens cifrados (`encryptOAuthTokens`).
- **Dependencias:** T4.
- **Out of scope:** exposición HTTP (T7), OAuth real.

---

### T6 — [Rev 2] Contratos de sesión en `@ally/contracts`
- **Lane:** shared (`@ally/contracts`).
- **Goal:** definir el shape de **respuesta** de sesión/usuario y el enum de proveedores, como fuente única.
  **No** re-envuelve endpoints de better-auth.
- **Acceptance criteria:**
  - `src/auth.ts`: **`AuthProvider`** enum Zod (`"google" | "notion"`); `SessionUser` (Zod) espejando
    `auth.$Infer.Session.user` (`id: string`, `email`, `name`, `emailVerified`, `image`, `createdAt`)
    **+ `linkedProviders: AuthProvider[]`**; `SessionResponse` (`{ user, session }`). Tipos inferidos exportados.
  - Barrel `src/index.ts` re-exporta.
  - Test-first: assertion type-level de que `auth.$Infer.Session.user` es asignable a `SessionUser` (rompe si
    cambia el shape). **[Rev 2] Sin constantes de contraseña.**
- **Interfaces/contratos:** `SessionResponse` es exactamente lo que devuelve `GET /me` (T8).
- **Dependencias:** T5 (posición en la cadena). Conceptualmente solo necesita el shape de sesión de T3.
- **Out of scope:** schemas de input OAuth (los posee better-auth); `AuthErrorCode` (diferible).

---

### T7 — [Rev 2] Montar better-auth en Hono + middleware de sesión
- **Lane:** backend (`apps/api`).
- **Goal:** exponer las rutas de auth (incluidos **callbacks OAuth**) por HTTP y poblar el contexto con
  `user`/`session`.
- **Acceptance criteria:**
  - `apps/api/src/app.ts`: `Hono<{ Variables: { user: ... | null; session: ... | null } }>`; montar
    `app.on(["POST","GET"], "/api/auth/*", (c) => auth.handler(c.req.raw))` (cubre
    `/sign-in/social`, `/callback/:provider`, `/get-session`, `/sign-out`).
  - `src/middleware/session.ts`: `app.use("*", ...)` con `auth.api.getSession({ headers: c.req.raw.headers })`
    → `c.set(user/session)` (o `null`); degrada a `null` si la lookup falla (no 500).
  - Test-first (`app.request`) **con sesión sembrada** (como en T5, sin OAuth real): una request con la
    cookie de sesión válida deja `c.get("user")` poblado; sin cookie, `null`.
- **Interfaces/contratos:** base de auth = `/api/auth/*`. Contexto Hono expone `user`/`session` a todas las rutas.
- **Dependencias:** T6 (posición en la cadena). Necesita el `app` de T2 y el `auth` operativo de T5.
- **Out of scope:** guard de rutas protegidas y `/me` (T8).

---

### T8 — Guard `requireAuth` + ruta protegida `GET /me` (tenancy)
- **Lane:** backend (`apps/api`).
- **Goal:** materializar el punto donde nace la **tenancy** (`userId`) y validar la cadena completa.
- **Acceptance criteria:**
  - `src/middleware/require-auth.ts`: `c.get("user")` `null` → `401`; si no, expone `userId = user.id` (tenant).
  - `src/routes/me.ts`: `GET /me` protegido, devuelve `SessionResponse` de `@ally/contracts` (incluye
    `linkedProviders`).
  - Test-first: `GET /me` sin cookie → `401`; con sesión sembrada válida → `200` + `user` que valida contra
    `SessionResponse`.
- **Interfaces/contratos:** `requireAuth` es el middleware estándar que **toda ruta de dominio futura** usará
  para obtener el `userId`/tenant. `/me` respeta el contrato de T6.
- **Dependencias:** T7 (última de la cadena). Usa el contrato de T6 y el middleware de sesión de T7.
- **Out of scope:** rutas de dominio (subjects, connectors, etc.). `/me` es el único endpoint protegido acá.

---

## Resumen de orden de ejecución (estrictamente secuencial, una por vez)

Cada paso arranca recién cuando el anterior está implementado, testeado y **revisado por el usuario**. Sin
paralelismo — es la disciplina del repo (control máximo, un diff a la vez).

1. **T1** — infra local `docker-compose` (Postgres+Redis).
2. **T2** — scaffold `apps/api` (Hono + `/health`).
3. **T3** — `@ally/auth` con social providers (Google + Notion) + env.
4. **T4** — generar + migrar tablas de auth — *primera migración reviewable.*
5. **T5** — cablear schema + test de integración con sesión sembrada.
6. **T6** — contratos de sesión + `AuthProvider`/`linkedProviders`.
7. **T7** — montaje en Hono (rutas + callbacks OAuth) + middleware de sesión.
8. **T8** — guard `requireAuth` + `GET /me`.

Cada tarea: diff pequeño, pocos archivos, test-first, revisable a ojo. Nada de dumps multi-feature.
El flujo OAuth real (Google/Notion) se valida E2E manual tras registrar las apps; los tests unitarios usan
sesiones sembradas para no depender de proveedores externos.
