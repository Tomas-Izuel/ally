# ally — AUTH (API-side): development log (backend)

> Escrito por `backend-engineer`. Consume `00-architecture.md` (Rev 2) y `01-tasks.md`.
> **Este log cubre T1, T2 y T3.** Detenido a propósito antes de T4 por instrucción explícita —
> pendiente de revisión humana antes de continuar la cadena.

---

## T1 — Infra local: `docker-compose` (Postgres + Redis)

**Qué:** `docker-compose.yml` en la raíz del repo con dos servicios, sin cambios a ningún package:

- `postgres`: imagen `pgvector/pgvector:pg16`, puerto `5432:5432`, volumen nombrado
  `ally_postgres_data` (persistente), credenciales de dev hardcodeadas (`user`/`password`/`ally`) que
  **coinciden con** `packages/db/.env.example` (`DATABASE_URL=postgres://user:password@localhost:5432/ally`),
  healthcheck vía `pg_isready`.
- `redis`: imagen `redis:7`, puerto `6379:6379`, volumen nombrado `ally_redis_data`, healthcheck vía
  `redis-cli ping`. No lo usa la auth MVP todavía (queda listo para el sistema, según el arch doc).

**Por qué credenciales hardcodeadas y no un `.env` de compose:** son credenciales de desarrollo local, no
secretos reales, y ya existe `packages/db/.env.example` documentando el `DATABASE_URL` resultante. Duplicar
esas mismas vars en un `.env.example` de compose habría sido una segunda fuente de verdad para el mismo
dato. Si en el futuro se necesita parametrizar (ej. CI con credenciales distintas), se puede migrar a
`${VAR:-default}` sin romper nada.

**pgvector — extensión NO creada todavía (a propósito):** la imagen trae la extensión disponible
(confirmado: `SELECT * FROM pg_available_extensions WHERE name='vector'` → `default_version 0.8.4`,
`installed_version` vacío), pero no corrí `CREATE EXTENSION vector` porque el `README.md` de `@ally/db` ya
deja explícito que los parámetros del primer schema de vectores (dimensiones, métrica de distancia, tipo de
índice HNSW/IVFFlat) son decisión del `ai-advisor`, pendiente. Crear la extensión ahora sin ese contexto
sería adelantarse a una decisión que no me corresponde. Cuando el `ai-advisor` defina el primer schema con
columna `vector(...)`, la migración de Drizzle correspondiente puede incluir `CREATE EXTENSION IF NOT EXISTS
vector` (drizzle-kit soporta extensiones vía SQL custom en la migración, o se agrega a mano en el `.sql`
generado — a decidir en esa tarea).

**Verificación real ejecutada** (no solo documentada):

```bash
docker compose up -d
docker compose ps                      # ambos "healthy"
docker exec ally-postgres-1 pg_isready -U user -d ally   # "accepting connections"
docker exec ally-redis-1 redis-cli ping                   # "PONG"
```

Además, creé (no commiteado — cae bajo `.gitignore: .env`) `packages/db/.env` con
`DATABASE_URL=postgres://user:password@localhost:5432/ally` y ejecuté una query real (no solo el import
lazy que ya cubre el test existente de `@ally/db`) contra el Postgres del compose:

```bash
cd packages/db && bun -e '
import { db } from "./src/index";
import { sql } from "drizzle-orm";
console.log(JSON.stringify(await db.execute(sql`select 1 as ok`)));
'
# => [{"ok":1}]
```

`bun test` de `@ally/db` sigue en verde (1 pass) sin tocar ningún archivo del package.

**Archivos creados:**
- `/Volumes/SSD/Work/ally/docker-compose.yml`
- `/Volumes/SSD/Work/ally/packages/db/.env` (NO commiteado, gitignored — solo para mi verificación local;
  cada dev debe crear el suyo copiando `.env.example`)

**Out of scope respetado:** nada de infra de prod/RDS, nada de TLS/tuning, Redis no cableado a nada.

**Cómo levantar / verificar (para cualquiera que retome esto):**
```bash
docker compose up -d
docker compose ps                                          # ambos deben decir "healthy"
docker exec ally-postgres-1 pg_isready -U user -d ally
docker exec ally-redis-1 redis-cli ping
cp packages/db/.env.example packages/db/.env               # si no existe ya
cd packages/db && bun test                                 # smoke de que el cliente se construye
docker compose down                                          # para parar (con -v para borrar volúmenes)
```

---

## T2 — Scaffold `apps/api` (Bun + Hono v4)

**Qué:** `apps/api` pasa de vacío (`.gitkeep`) a un esqueleto mínimo Hono + Bun, con un solo endpoint
`GET /health`. Estructura, siguiendo la convención de sub-apps por dominio (skill `hono-bun`):

- `apps/api/package.json` — nombre del package: **`api`** (sin scope `@ally/`). Esto es intencional y no
  arbitrario: el `package.json` de la raíz **ya** tiene `"dev:api": "pnpm --filter api dev"` (preexistente,
  no lo toqué), y el filtro de pnpm resuelve por `name` del package. Si lo hubiera nombrado `@ally/api` ese
  script preexistente se habría roto. Scripts: `dev` (`bun run --hot src/index.ts`), `test` (`bun test`),
  `typecheck` (`tsc --noEmit`). Dependencia: `hono@^4.12.30` (instalada vía `pnpm install` en la raíz —
  única instalación de dependencias que corrí, acotada a esta necesidad).
- `apps/api/tsconfig.json` — mismo shape que `packages/db/tsconfig.json` (target/module/moduleResolution
  Bundler, `strict`, `noUncheckedIndexedAccess`, `types: ["bun"]`, `noEmit`), `include: ["src"]`.
- `apps/api/src/routes/health.ts` — sub-app de dominio, **métodos encadenados** (no partidos en
  statements separados) para no romper la inferencia de tipos end-to-end que necesitará `AppType`/`hc`
  más adelante:
  ```ts
  export const health = new Hono().get("/", (c) => c.json({ status: "ok" }));
  ```
- `apps/api/src/app.ts` — app raíz delgada, monta el sub-app:
  ```ts
  export const app = new Hono().route("/health", health);
  export type AppType = typeof app;
  ```
  `AppType` ya exportado desde T2 (lo pide el acceptance criteria) para que T7/T8 y un futuro cliente
  tipado (`hc<AppType>`) lo consuman sin refactor.
- `apps/api/src/index.ts` — entry Bun nativo, **sin** `@hono/node-server`:
  ```ts
  export default {
    fetch: app.fetch,
    port: Bun.env.PORT ? Number(Bun.env.PORT) : 3000,
  };
  ```
  Puerto default `3000`, coincide con `BETTER_AUTH_URL=http://localhost:3000` que usará T3.
- `apps/api/src/app.test.ts` — **escrito antes que la implementación** (TDD rojo→verde): pega contra la app
  completa vía `app.request("/health")` y verifica `status === 200` y el body exacto `{ status: "ok" }`.

**Contrato expuesto (para frontend y futuras tareas backend):**
- `GET /health` → `200 application/json` → `{ "status": "ok" }`.
- `export const app` y `export type AppType` desde `apps/api/src/app.ts` — punto de entrada para montar
  rutas de dominio futuras (`app.route(...)`) y para tipado end-to-end (`hc<AppType>`) cuando el front lo
  necesite.

**Decisiones/trade-offs:**
- Shape del health check (`{ status: "ok" }"`) es una elección mínima propia — el arch/tasks doc no
  especificaba el body, solo "200". Si el frontend o un load balancer necesitan más campos (uptime, versión,
  chequeo de DB), es una extensión trivial y no rompe el contrato actual (se agregarían campos, no se
  quitaría `status`).
- No agregué `app.onError`/`notFound` centralizados todavía — el arch doc no lo pide para T2 y hacerlo
  ahora sería anticipar T7/T8 sin necesidad; lo dejo para cuando haya rutas que puedan fallar de verdad.

**Tests escritos:** `apps/api/src/app.test.ts` (1 test, TDD: escrito en rojo antes de crear `app.ts`/
`routes/health.ts`, quedó en verde tras implementar).

**Cómo correr:**
```bash
cd apps/api
bun test                    # 1 pass
bun x tsc --noEmit          # typecheck limpio
bun run --hot src/index.ts  # o: pnpm --filter api dev (desde la raíz)
curl -i http://localhost:3000/health   # => 200 {"status":"ok"}
```

**Resultado real de `bun test` (apps/api):**
```
bun test v1.3.14 (0d9b296a)

 1 pass
 0 fail
 2 expect() calls
Ran 1 test across 1 file. [13.00ms]
```

**Verificación manual HTTP real ejecutada** (no solo el test): levanté `bun run src/index.ts` y también
`pnpm --filter api dev` desde la raíz, y en ambos casos `curl -i http://localhost:3000/health` devolvió
`200` con `{"status":"ok"}`. Procesos de verificación matados al terminar, puerto 3000 liberado.

**Efecto secundario de `pnpm install`:** al instalar `hono`, pnpm agregó automáticamente 4 entradas a
`minimumReleaseAgeExclude` en `pnpm-workspace.yaml` (paquetes resueltos más nuevos que la política de
"minimum release age" del repo: `hono@4.12.30` y tres subdependencias de `@aws-sdk/*` que ya estaban
pendientes de otro package). Es un efecto mecánico del propio `pnpm install`, no una edición manual mía —
lo señalo para que quede trazado, no lo revertí porque es necesario para que `hono` se instale bajo esa
política.

**Out of scope respetado:** nada de rutas de auth, nada de middleware de sesión, nada de rutas de dominio.
Solo esqueleto + `/health`.

---

## T3 — Package `@ally/auth`: config de better-auth con social providers + env

**Qué:** nuevo package `packages/auth/` (`@ally/auth`), dueño de la instancia `betterAuth(...)`. **Solo
config/bootstrap** — sin schema Drizzle cableado (eso es T4/T5), sin montaje en Hono (T7/T8), sin
`emailAndPassword`, sin lógica de connector.

**Archivos creados:**
- `packages/auth/package.json` — sigue la convención de `@ally/db`/`@ally/contracts` (`type: module`,
  `main`/`types`/`exports` apuntan directo a `./src/index.ts`, sin build). Deps: `@ally/db` (`workspace:*`),
  `better-auth`, `zod`. Scripts `typecheck` / `test`.
- `packages/auth/tsconfig.json` — copia exacta del shape de `packages/db/tsconfig.json` (target/module
  `Preserve`/moduleResolution `Bundler`, `strict`, `noUncheckedIndexedAccess`, `types: ["bun"]`, `noEmit`),
  `include: ["src"]` (sin `drizzle.config.ts`, que no aplica acá).
- `packages/auth/.env.example` — documenta `BETTER_AUTH_SECRET`, `BETTER_AUTH_URL`, `TRUSTED_ORIGINS`,
  `GOOGLE_CLIENT_ID`/`SECRET`, `NOTION_CLIENT_ID`/`SECRET` (todas vacías/placeholder, ningún secreto real).
  Nota explícita: `DATABASE_URL` es responsabilidad de `@ally/db` (su propio `.env.example`), no se duplica acá.
- `packages/auth/src/env.ts` — Zod (v4) fail-fast. Exporta:
  - `envSchema` (interno) y `type Env = z.infer<typeof envSchema>`.
  - `parseEnv(source: Record<string, string | undefined>): Env` — función **pura**, no evalúa
    `process.env` por sí sola. Decisión clave: **no** hice `export const env = parseEnv(process.env)` a
    nivel de módulo en `env.ts` (a diferencia de `packages/db/src/client.ts`) porque eso rompía el import
    estático de `env.test.ts` — el módulo tiraba al cargarse, antes de que corriera ningún test, incluso
    los que *querían* probar el caso "falta una var". Mover el fail-fast eager a `auth.ts` (que sí hace
    `parseEnv(process.env)` a nivel de módulo) resuelve esto sin perder la garantía: **cualquiera que
    importe `@ally/auth` sigue fallando inmediato** si falta una var; `env.ts` en aislamiento queda
    puramente testeable.
  - `TRUSTED_ORIGINS` se parsea como string coma-separada → `string[]` (trim + filter de vacíos) vía
    `.transform()` + `.refine()`.
  - Mensajes de error: cada campo tiene su propio `error` custom (Zod v4, sintaxis unificada
    `{ error: "..." }`, no `message`/`errorMap` viejos). Si falla, `parseEnv` tira
    `Error("[@ally/auth] Invalid environment configuration:\n" + z.prettifyError(...))` — lista cada
    campo inválido/faltante por nombre.
- `packages/auth/src/env.test.ts` — test-first. Cubre: parseo feliz con set completo dummy; split de
  `TRUSTED_ORIGINS` multi-origen; **7 tests generados dinámicamente** (uno por variable) que verifican que
  falta esa var tira con un mensaje que menciona su nombre; `BETTER_AUTH_URL` inválida (no-URL) tira;
  `TRUSTED_ORIGINS` vacía tira.
- `packages/auth/src/auth.ts` — `export const auth = betterAuth({...})`:
  - `database: drizzleAdapter(db, { provider: "pg" })` — **sin `schema`**, a propósito (bootstrap
    chicken-and-egg del arch doc §5; comentario en el código lo explica). `db` viene de `@ally/db`.
  - `secret`/`baseURL`/`trustedOrigins` desde `env` (llamando `parseEnv(process.env)` a nivel de módulo —
    el punto real de fail-fast de todo el package).
  - `socialProviders: { google: {...}, notion: {...} }` — **Notion como provider social nativo**
    (`socialProviders.notion`, confirmado vía Context7 contra `docs/authentication/notion.mdx` de
    better-auth, disponible desde la release 1.3 y presente en 1.6.23). **No** usé `genericOAuth` — no
    hizo falta, el nativo cubre el caso.
  - `account: { encryptOAuthTokens: true, updateAccountOnSignIn: true, accountLinking: { enabled: true,
    trustedProviders: ["google", "notion"] } }` — tal cual el arch doc (D3).
  - **Sin `emailAndPassword`** — omitido por completo (no solo `enabled: false`), verificado por test que
    la clave ni siquiera existe en `auth.options`.
- `packages/auth/src/auth.test.ts` — test-first (rojo confirmado antes de escribir `auth.ts`: `bun test`
  tiraba "Cannot find module './auth'" en las 5 tests). Patrón de siembra de env vars en `beforeAll` +
  `import()` dinámico, igual que `packages/db/src/index.test.ts` (el `SQL` client de Bun es lazy, no abre
  conexión real). Cubre: construcción sin throw; `google`/`notion` configurados con las credenciales
  correctas leídas de `env`; ausencia de `emailAndPassword`; `account.encryptOAuthTokens` /
  `updateAccountOnSignIn` / `accountLinking` correctos; `secret`/`baseURL`/`trustedOrigins` reflejan el env.
  **Ningún test golpea red ni Postgres real** — todo vía `auth.options` (propiedad expuesta por el tipo
  `Auth<Options>` de better-auth, verificado leyendo `node_modules/better-auth/dist/types/auth.d.mts` en un
  sandbox de prueba: `options: Options` es literalmente la config pasada).
- `packages/auth/src/index.ts` — `export { auth } from "./auth"` + `export type Session = typeof
  auth.$Infer.Session` (import type-only de `auth` para el `typeof`).
- `packages/auth/README.md` — documenta el layout, por qué el adapter no tiene `schema` todavía, la
  distinción D3 (login vs. token del connector), y qué queda diferido (T4/T5/T6/T7/T8), siguiendo el
  mismo estilo que los README de `@ally/db`/`@ally/contracts`.

**Investigación previa (Context7, better-auth actual — no de memoria):**
- Resolví `better-auth` → `/better-auth/better-auth` (5328 snippets, reputación High). Confirmé:
  `socialProviders.notion: { clientId, clientSecret }` (nativo, doc `authentication/notion.mdx`);
  `account.encryptOAuthTokens`/`updateAccountOnSignIn`/`accountLinking.trustedProviders` (doc
  `reference/options.mdx`); `drizzleAdapter(db, { provider: "pg" })` desde `better-auth/adapters/drizzle`
  (coincide con lo que ya traía el arch doc); `secret`/`baseURL`/`trustedOrigins`/`session.expiresIn`
  (doc `reference/options.mdx`).
- Además instalé `better-auth@1.6.23` en un sandbox aislado (`/private/tmp/.../scratchpad/ba-probe`,
  **no** en el repo) para leer directamente los `.d.mts` y confirmar dos cosas que Context7 no dejaba 100%
  claras: (1) el import correcto es `better-auth/adapters/drizzle` (verificado contra el `exports` map del
  `package.json` real — hay una ruta alternativa `@better-auth/drizzle-adapter` en algunos snippets viejos
  de la doc que **no** es la que usa este paquete); (2) `drizzleAdapter`'s `schema` es opcional
  (`schema?: Record<string, any> | undefined`), confirmando que el bootstrap sin schema es válido; (3) el
  objeto que devuelve `betterAuth()` expone `options: Options` (la config literal), lo que hizo posible
  testear "expone los proveedores" sin llamadas HTTP/DB reales. Sandbox borrado al terminar.

**Decisiones/trade-offs:**
- **`env` no eager en `env.ts`, sí en `auth.ts`.** Explicado arriba — es el único desvío real de "seguir
  el patrón de `@ally/db` al pie de la letra"; lo hice porque el patrón de `@ally/db` no necesita testear
  el *parser* en aislamiento (no tiene uno: valida un solo string), mientras que acá el acceptance
  criteria pide explícitamente testear que "env.ts tira con mensaje claro si falta una var" para **cada**
  variable — eso exige una función pura invocable con distintos inputs, no un side-effect de import.
- **No usé `genericOAuth`** (mencionado como fallback en el arch doc) — el provider nativo de Notion
  cubrió todo lo que T3 pedía, sin bloqueos.
- **No agregué `drizzle-orm` como dependencia directa de `@ally/auth`** — `auth.ts` no lo importa
  directamente (solo pasa el `db` ya construido de `@ally/db`, que sí depende de `drizzle-orm`). Es
  peer-dependency opcional de `better-auth`, satisfecha transitivamente vía el workspace.
- **`pnpm-workspace.yaml` no cambió** con este install (a diferencia de T2 con `hono`) — `better-auth`
  resolvió dentro de la política de `minimumReleaseAgeExclude` sin necesitar excepción nueva. Único
  archivo modificado fuera de `packages/auth/`: `pnpm-lock.yaml`.

**Contratos expuestos (para T4+ y futuros LLMs):**
- `import { auth } from "@ally/auth"` — instancia lista para: (a) que el CLI `better-auth generate` la lea
  como `--config` (T4); (b) que T5 le cablee `schema`; (c) que T7 monte `auth.handler`/`auth.api.getSession`
  en Hono.
- `import type { Session } from "@ally/auth"` — `typeof auth.$Infer.Session`, fuente de tipos para el
  `SessionUser`/`SessionResponse` de T6 (`@ally/contracts`).
- `auth.options.socialProviders` = `{ google: {...}, notion: {...} }`; `auth.options.account` = el objeto
  de arriba. Estos son introspectables en tests sin red — útil si T4+ necesita verificar config sin
  reimplementar el parseo.
- **D3 sigue sin romperse:** nada en este package expone el token de Notion a un connector; `auth.api.
  getAccessToken` existe (de better-auth) pero no se llama desde ningún lado acá.

**Tests escritos y cómo correrlos:**
```bash
cd packages/auth
bun test          # 16 pass, 0 fail, 28 expect() calls (2 archivos: env.test.ts, auth.test.ts)
bun x tsc --noEmit  # limpio
```

**Resultado real de `bun test` (packages/auth):**
```
bun test v1.3.14 (0d9b296a)

 16 pass
 0 fail
 28 expect() calls
Ran 16 tests across 2 files. [80.00ms]
```

**Resultado real de `tsc --noEmit`:** sin salida (limpio). Un solo error intermedio detectado y corregido
antes de cerrar la tarea: `auth.test.ts` intentaba leer `auth.options.emailAndPassword?.enabled`, pero como
`auth.options` está tipado como la config **literal** pasada a `betterAuth()` (no el `BetterAuthOptions`
completo con defaults), esa clave no existe en el tipo si nunca se configuró — exactamente lo que quería
probar. Cambié el assert a `Object.hasOwn(auth.options, "emailAndPassword")` (`false`), que verifica lo
mismo sin pelear con el tipo.

**Verificación de que no rompí nada existente:** corrí `bun test` en `packages/db` (1 pass) y `apps/api`
(1 pass) después del `pnpm install` — ambos siguen verdes. `git status --short` muestra solo
`pnpm-lock.yaml` modificado + `packages/auth/` sin trackear; nada más tocado.

**Out of scope respetado (explícito):** sin `schema` de Drizzle cableado al adapter, sin migración, sin
`better-auth generate` corrido, sin montaje en Hono/`apps/api`, sin `genericOAuth`, sin lógica de
connector, sin tocar `@ally/contracts` ni `apps/web`/`apps/landing`.

---

## Estado y próximos pasos

**Detenido intencionalmente después de T3**, por instrucción explícita, para revisión humana antes de
continuar con T4 (generar + migrar las tablas de auth — primera migración reviewable del repo). No se
tocó ningún archivo de `packages/contracts`, `packages/intelligence`, `packages/db/src/schema/`, ni
`apps/web`/`apps/landing`.

Infra de T1 (`docker compose`) sigue siendo el prerequisito para T4/T5 (necesita Postgres real para migrar
y para el test de integración de T5). Confirmar que sigue corriendo (`docker compose ps`) antes de
arrancar T4; si no, `docker compose up -d`.

**Prerrequisito externo que sigue pendiente** (no bloquea T4, sí bloquea el E2E real de T7 en adelante):
registrar las apps OAuth de Google y Notion (`*_CLIENT_ID`/`*_CLIENT_SECRET` reales, redirect URIs
`http://localhost:3000/api/auth/callback/{google,notion}`).
