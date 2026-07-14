# ally — AUTH (API-side): development log (backend)

> Escrito por `backend-engineer`. Consume `00-architecture.md` (Rev 2) y `01-tasks.md`.
> **Este log cubre T1–T8** (T6 incluye su follow-up de anti-deriva, Opción A). **T8 es la última tarea de
> la cadena — el MVP de auth API-side (T1–T8) está completo**, pendiente de revisión humana. Ver "Estado
> final" al cierre de la sección T8 para lo que queda explícitamente fuera de alcance.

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

## T4 — Generar y migrar las tablas de auth (`user`, `session`, `account`, `verification`)

**Qué:** primera migración del repo. Materializa el schema de better-auth como Drizzle en `@ally/db`
(Opción A / D1) y lo aplica contra el Postgres de T1.

### Bloqueador real encontrado y cómo se resolvió (léase antes de volver a regenerar)

El comando literal del arch/tasks doc **no funciona tal cual está escrito**:

```bash
bun x @better-auth/cli generate --config packages/auth/src/auth.ts --output packages/db/src/schema/auth.ts
# → "Couldn't read your auth config. Error: Cannot find module 'bun'"
```

**Causa raíz:** el CLI de better-auth (paquete real: `@better-auth/cli@1.4.21` — `better-auth` en sí
**no** tiene bin, así que es `bun x @better-auth/cli`, no `bun x better-auth`) carga `--config` vía
`jiti` (loader de TS basado en Node), que implementa su propia resolución de módulos y no conoce el
módulo virtual `"bun"`. `packages/auth/src/auth.ts` importa `db` desde `@ally/db`, cuyo `src/client.ts`
hace `import { SQL } from "bun"` — esa importación no resuelve bajo `jiti`, sin importar si el CLI se
invoca vía `bun x` o `npx`. Es una incompatibilidad estructural (código Bun-nativo vs. herramienta de
codegen basada en Node), no un error de configuración. Confirmado además que esta versión del CLI **no
tiene flag `--adapter`** (a diferencia de lo que sugieren algunos posts/docs viejos) — solo
`--config`/`--output`/`--cwd`/`--yes`; el adapter se infiere del config.

**Cómo lo resolví (sin tocar `packages/auth/src/auth.ts` ni `@ally/db`):** `generate` nunca ejecuta
queries reales contra `db` — solo inspecciona las opciones estáticas del adapter (`provider`, nombres de
campo) para emitir código Drizzle. Así que creé un config **temporal, no commiteado**
(`packages/auth/src/_generate-only.config.ts`) con las mismas opciones que `auth.ts` (mismos
`socialProviders`/`account`/`session`/etc.) pero con un `db` inerte (`{} as unknown as
Parameters<typeof drizzleAdapter>[0]`) en vez del `db` real de `@ally/db` — evitando así la cadena de
imports que llega a `"bun"`. Corrí el CLI contra ese config, y lo borré inmediatamente después de generar
(`rm packages/auth/src/_generate-only.config.ts`) — **no queda en el working tree ni se commitea**. El
procedimiento completo, con el snippet exacto, queda documentado en `packages/auth/README.md` (sección
"Regenerating the Drizzle schema") para que la próxima vez que cambie `auth.ts` no haya que
redescubrir esto.

**Verificación de que esto es válido y no una desviación de la Opción A:** el `.sql` resultante (ver
abajo) es exactamente el schema estándar de better-auth para `provider: "pg"` con los mismos
`socialProviders`/`account` que el `auth.ts` real — el stub de `db` solo afecta la introspección de
Drizzle en tiempo de generación, no el shape de las tablas emitidas (que depende de las *opciones* de
`betterAuth()`, no de la instancia de conexión). No hubo que editar a mano ninguna columna generada.

### Pasos ejecutados

1. **Generar el schema Drizzle** (con el workaround de arriba) →
   `packages/db/src/schema/auth.ts` (nuevo archivo, generado — **no editar a mano**, regenerar).
2. **Barrel:** `packages/db/src/schema/index.ts` ahora hace `export * from "./auth"` (antes `export {}`).
3. **`pnpm --filter @ally/db db:generate`** (drizzle-kit real, sin workarounds — este paso sí corre
   normal porque `drizzle.config.ts` no importa `@ally/db`, solo lee `DATABASE_URL` de `process.env` y el
   schema TS ya generado) → `packages/db/migrations/0000_wakeful_captain_cross.sql` +
   `packages/db/migrations/meta/{_journal.json,0000_snapshot.json}`.
4. **Review a ojo del `.sql`** (íntegro, pegado abajo) — confirmado: `user.id text PRIMARY KEY`,
   `user.email` unique, `account` con `provider_id`/`account_id`/`access_token`/`refresh_token`/
   `access_token_expires_at`/`refresh_token_expires_at`/`id_token`/`scope` + FK `user_id` → `user.id` **ON
   DELETE CASCADE**, `session.token` unique + FK `user_id` cascade, índices en `account.user_id`,
   `session.user_id`, `verification.identifier`. Solo `CREATE TABLE`/`ALTER TABLE ADD CONSTRAINT`/`CREATE
   INDEX` — **sin drops** (primera migración). Nota: `account.password` existe como columna nullable —
   es el default de better-auth para la tabla `account` compartida entre todos los métodos de auth
   (incluso sin `emailAndPassword` configurado); se acepta tal cual (D2: no parchear a mano los defaults
   generados).
5. **`pnpm --filter @ally/db db:migrate`** — falló la primera vez: `drizzle-kit migrate` necesita un
   driver Postgres compatible con Node instalado como devDependency para su **propia** conexión (esto es
   independiente del driver de runtime de la app, que sigue siendo `drizzle-orm/bun-sql`/`Bun.sql` — no
   cambia nada de `@ally/db/src/client.ts`). Agregué `postgres` como devDependency de `@ally/db`
   (`pnpm --filter @ally/db add -D postgres`) — único cambio de dependencias de esta tarea. Documentado en
   `packages/db/README.md`.
6. **Migración aplicada** contra el Postgres de T1 (`docker compose ps` confirmó "healthy" antes de
   empezar). Verificación real post-migración con `psql` (no solo confiar en el log de drizzle-kit):
   `\dt` → 4 tablas (`account`, `session`, `user`, `verification`); `\d account` y `\d "user"` confirman
   tipos/columnas/FKs exactos del `.sql`.

**`better-auth migrate` NO se usó (nunca se invocó). `drizzle-kit push` NO se usó.**

### `.sql` de migración completo (`packages/db/migrations/0000_wakeful_captain_cross.sql`)

```sql
CREATE TABLE "account" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"provider_id" text NOT NULL,
	"user_id" text NOT NULL,
	"access_token" text,
	"refresh_token" text,
	"id_token" text,
	"access_token_expires_at" timestamp,
	"refresh_token_expires_at" timestamp,
	"scope" text,
	"password" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL
);
--> statement-breakpoint
CREATE TABLE "session" (
	"id" text PRIMARY KEY NOT NULL,
	"expires_at" timestamp NOT NULL,
	"token" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp NOT NULL,
	"ip_address" text,
	"user_agent" text,
	"user_id" text NOT NULL,
	CONSTRAINT "session_token_unique" UNIQUE("token")
);
--> statement-breakpoint
CREATE TABLE "user" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"email" text NOT NULL,
	"email_verified" boolean DEFAULT false NOT NULL,
	"image" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "user_email_unique" UNIQUE("email")
);
--> statement-breakpoint
CREATE TABLE "verification" (
	"id" text PRIMARY KEY NOT NULL,
	"identifier" text NOT NULL,
	"value" text NOT NULL,
	"expires_at" timestamp NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "account" ADD CONSTRAINT "account_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "session" ADD CONSTRAINT "session_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "account_userId_idx" ON "account" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "session_userId_idx" ON "session" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "verification_identifier_idx" ON "verification" USING btree ("identifier");
```

### Contratos expuestos (para T5+ y futuros LLMs)

- `packages/db/src/schema/auth.ts` exporta `user`, `session`, `account`, `verification` (tablas Drizzle
  `pgTable`) + `userRelations`/`sessionRelations`/`accountRelations`. **Generado — no editar a mano.**
  Regenerar vía el procedimiento de `packages/auth/README.md` si cambia `auth.ts`.
- `packages/db/src/schema/index.ts` re-exporta todo `./auth` — cualquiera que importe `@ally/db`
  (`import { schema } from "@ally/db"` o `import * as schema from "@ally/db/src/schema"`) ve las 4 tablas.
- `user.id: text` PK confirmado (D2) — toda FK `user_id` de dominio futura debe ser `text`.
- Las 4 tablas existen y están migradas en el Postgres local (`docker compose`, T1).
- `packages/db/package.json` tiene una devDependency nueva: `postgres` (solo para `drizzle-kit`
  generate/migrate; el runtime de la app sigue en `drizzle-orm/bun-sql`).

### Archivos tocados/creados

- `packages/db/src/schema/auth.ts` (nuevo, generado)
- `packages/db/src/schema/index.ts` (barrel actualizado)
- `packages/db/migrations/0000_wakeful_captain_cross.sql` (nuevo)
- `packages/db/migrations/meta/_journal.json`, `meta/0000_snapshot.json` (nuevos, metadata de drizzle-kit)
- `packages/db/package.json` (+`postgres` devDependency)
- `pnpm-lock.yaml` (mecánico, por el install de arriba)
- `packages/auth/README.md` (documenta el workaround de regeneración + estado T4)
- `packages/db/README.md` (documenta la devDependency `postgres` y que ya no está "foundation only")
- **Nada tocado** en `packages/auth/src/auth.ts` (el adapter sigue **sin** `schema` — eso es T5),
  `packages/contracts`, `apps/api`, `apps/web`, `apps/landing`.

### Verificación ejecutada

```bash
# Postgres de T1 seguía "healthy" (docker compose ps) — no hizo falta levantarlo de nuevo.

cd packages/db
DATABASE_URL=postgres://user:password@localhost:5432/ally bun x tsc --noEmit   # limpio
DATABASE_URL=postgres://user:password@localhost:5432/ally bun test             # 1 pass

cd packages/auth
bun x tsc --noEmit   # limpio
bun test             # 16 pass, 0 fail (verificado que sigue igual que en T3 — ver nota abajo)

cd apps/api
bun x tsc --noEmit   # limpio
bun test             # 1 pass (sin cambios, no tocado en T4)
```

**Nota sobre un efecto secundario que casi rompe el test de T3 (y cómo se corrigió):** para el primer
intento de generación (antes de descubrir que el workaround con config-stub no necesitaba env vars
reales) creé un `packages/auth/.env` de desarrollo con valores dummy. Bun autocarga `.env` desde el cwd
en `bun test`, y como `auth.test.ts` usa `??=` para sus propios valores dummy (T3), ese `.env` pisaba el
valor esperado por un test (`BETTER_AUTH_SECRET`), rompiéndolo. Al pasar al workaround final (config-stub
con valores inertes hardcodeados, sin leer `process.env`), ese `.env` dejó de ser necesario — lo borré
(`rm packages/auth/.env`) y `bun test` de `@ally/auth` volvió a 16/16 verde. No quedó ningún `.env` nuevo
en el working tree; `packages/db/.env` (de T1, gitignored) es el único que sigue existiendo localmente.

### Decisiones/trade-offs

- **Config-stub temporal para el CLI en vez de tocar `@ally/db` o `auth.ts`:** alternativa descartada
  fue construir el `db` de generación con un driver Postgres real (`pg`/`postgres`) importado
  directamente en `auth.ts`, pero eso habría significado tocar el archivo de producción real solo para
  destrabar una herramienta de codegen — mayor blast radius que un archivo descartable. El stub inerte
  (`{} as unknown as ...`) es válido porque `generate` no ejecuta ninguna query.
- **`postgres` como devDependency de `@ally/db`, no `pg`:** ambos están soportados por drizzle-kit;
  elegí `postgres` (paquete más liviano, API simple) sin razón más allá de preferencia — es
  intercambiable si el equipo prefiere `pg`.
- **No documenté esto como "desviación de la Opción A"** porque la Opción A (better-auth genera, drizzle-kit
  migra) sigue intacta — el bloqueo era puramente sobre *cómo invocar* el generador de better-auth en un
  monorepo Bun-nativo, no sobre la autoridad de migración ni el shape del schema resultante.

### Confirmación explícita de scope

**Me detuve antes de T5.** El adapter en `packages/auth/src/auth.ts` sigue sin `schema` cableado (línea
`drizzleAdapter(db, { provider: "pg" })`, sin tocar). No se escribió ningún test de integración contra
Postgres real vía `auth.api.getSession`. No se montó nada en Hono/`apps/api`. Ningún archivo de
`packages/contracts` fue tocado.

---

## T5 — Cablear el schema en el adapter + verificación contra DB real

**Qué:** cierra el bootstrap chicken-and-egg dejado abierto desde T3/T4: `packages/auth/src/auth.ts`
ahora pasa `schema` al `drizzleAdapter`, y se agrega un test de integración que prueba ese cableado
contra el Postgres real de T1 sin ningún roundtrip OAuth.

### Cambio en `auth.ts` (el único cambio de producción)

```diff
-import { db } from "@ally/db";
+import { db, schema } from "@ally/db";
...
 export const auth = betterAuth({
   database: drizzleAdapter(db, {
     provider: "pg",
+    schema,
   }),
```

`schema` es el barrel `export * as schema from "./schema/index"` de `@ally/db` (ya existía, sin
cambios en `@ally/db`) — expone `{ user, session, account, verification, userRelations,
sessionRelations, accountRelations }`. Como los nombres de tabla/columna que better-auth espera
coinciden 1:1 con lo que el propio `better-auth generate` escribió en T4, no hizo falta ningún
override de `modelName` (la forma `schema: { ...schema, user: schema.users }` de la doc de
better-auth es solo para cuando los nombres difieren). Verificado con Context7 contra
`docs/adapters/drizzle.mdx` de better-auth.

### El test de integración — qué siembra, qué verifica, cómo hace teardown

Nuevo archivo: `packages/auth/src/session.integration.test.ts` (3 tests). Requiere Postgres real
(`docker compose up -d`, T1) — no toca red externa ni Google/Notion.

**El problema que hubo que resolver primero (documentado en el header del archivo y en el README):**
better-auth firma la cookie de sesión (`better-auth.session_token`) con HMAC-SHA256 sobre el secreto
(`packages/better-auth/src/crypto/index.ts`, función `makeSignature` — confirmado leyendo el código
fuente vía Context7). Esa función **no** es parte de la superficie pública del paquete (el subpath
`better-auth/crypto` solo re-exporta hashing de contraseñas — verificado contra el `exports` map real
de `node_modules/better-auth@1.6.23/package.json`). Sembrar una fila `session` a mano con un token
elegido por mí y luego construir la cookie firmada yo mismo habría significado reimplementar un
detalle interno no documentado — frágil, puede cambiar sin aviso en un futuro bump de better-auth.

**Solución adoptada (confirmada vía Context7 contra `docs/plugins/test-utils.mdx`, y verificada
leyendo directamente `node_modules/better-auth@1.6.23/dist/plugins/test-utils/*.mjs` para confirmar
que existe en la versión instalada):** better-auth expone oficialmente el plugin `testUtils()`
(`better-auth/plugins`) exactamente para este caso — mintear una sesión válida y firmada para un
`userId` dado sin pasar por OAuth. La documentación de better-auth es explícita: este plugin va en
una instancia **auxiliar, solo-para-test**, nunca en la config de producción. Por eso el test:

1. **Siembra directo, sin better-auth**, vía `@ally/db` (`db.insert(schema.user).values(...)` y
   `db.insert(schema.account).values(...)` con `providerId: "google"`) — esto prueba que el lado de
   **lectura** (`auth.api.getSession` y las aserciones de columnas de `account`) encuentra filas que
   better-auth nunca escribió, es decir, que el cableado `schema` del adapter mapea de verdad a estas
   tablas reales.
2. Construye una instancia `betterAuth()` **auxiliar y descartable** (definida solo dentro del test,
   nunca en `auth.ts`), con el **mismo** `db`, el **mismo** `schema` recién cableado, y el **mismo**
   `secret`/`baseURL` que la instancia real — más el plugin `testUtils()`. Su `ctx.test.login({
   userId })` escribe una fila `session` real en Postgres (a través del mismo adapter/schema bajo
   prueba) y devuelve un `Headers` con la cookie correctamente firmada.
3. Llama a `auth.api.getSession({ headers })` de la instancia **real** (importada de `./auth`, la que
   `packages/auth/src/auth.ts` exporta) y verifica que devuelve `user.id`/`user.email` del usuario
   sembrado en el paso 1 — esto es lo que prueba que el cableado del schema funciona de punta a punta
   contra Postgres real. Como ambas instancias comparten el mismo secreto, la cookie firmada por la
   auxiliar es válida para la real.
4. Verifica además, con una lectura directa vía `@ally/db` (`db.query.session.findFirst(...)`), que la
   fila `session` creada en el paso 2 tiene el `userId` correcto.
5. Un tercer test confirma que `auth.api.getSession` con headers vacíos devuelve `null` (sin sesión).

**Teardown:** `afterAll` llama `testCtx.test.deleteUser(seededUserId)` (helper del propio plugin,
vía el adapter) — el `ON DELETE CASCADE` en `session.user_id`/`account.user_id` (de la migración
`0000_wakeful_captain_cross.sql`, T4) se encarga de las filas `session`/`account` sembradas. Verificado
con `psql` tras correr los tests: `select count(*) from "user" where email like 't5-seed-%'` → `0`, y
lo mismo para `account`/`session` → `0`. Corrí la suite dos veces seguidas para confirmar que es
repetible (no quedan filas colgadas entre corridas).

### Problema de aislamiento entre archivos de test (y cómo se resolvió)

Al correr `bun test` a secas (todos los archivos del package en el mismo proceso), `auth.test.ts`
(T3, que siembra env vars dummy con `??=` y espera esos valores literales de vuelta) y el nuevo test
de integración (que necesita `DATABASE_URL`/`BETTER_AUTH_SECRET` **reales**) compiten por las mismas
variables de `process.env` — quien corra primero “gana” el `??=` y rompe al otro archivo. Es la misma
clase de problema que T4 ya había señalado con el autoload de `.env` de Bun.

**Solución:** en vez de tocar `auth.test.ts` (fuera de mi alcance — es de T3, ya revisado), separé la
ejecución en dos procesos `bun test` distintos vía el script `test` de `packages/auth/package.json`:

```diff
-    "test": "bun test"
+    "test": "bun test src/env.test.ts src/auth.test.ts && bun test src/session.integration.test.ts",
+    "test:unit": "bun test src/env.test.ts src/auth.test.ts",
+    "test:integration": "bun test src/session.integration.test.ts"
```

Cada invocación de `bun test` tiene su propio `process.env`, así que ya no compiten. **Trade-off
explícito:** esto hardcodea nombres de archivo en el script; documentado en el README para que quien
agregue un test unitario nuevo lo sume a la primera invocación (no a un glob genérico). Es la solución
mínima y explicada que pide CLAUDE.md — una alternativa más "limpia" (separar por carpeta
`src/unit/`/`src/integration/`) habría movido archivos de T3 fuera de mi alcance de T5.

**Importante:** correr `bun test` a secas (sin pasar por el script de `package.json`) vuelve a
reproducir el choque — usar siempre `bun run test` / `pnpm --filter @ally/auth test`.

### Contratos expuestos / estado de la instancia `auth`

- `packages/auth/src/auth.ts`: `drizzleAdapter(db, { provider: "pg", schema })` — el adapter ya
  resuelve modelos better-auth (`user`/`session`/`account`/`verification`) contra las tablas Drizzle
  reales de `@ally/db`, verificado contra Postgres.
- `auth.api.getSession({ headers })` operativo end-to-end contra Postgres real (probado); degrada a
  `null` sin cookie (probado). Sigue sin cablear en HTTP/Hono — eso es T7.
- Nada nuevo expuesto para connectors: D3 sigue intacto, el test no toca `getAccessToken` ni ningún
  flujo de connector.

### Archivos tocados/creados (diff atómico — 3 archivos)

- `packages/auth/src/auth.ts` — una línea (`schema` en el adapter) + comentario actualizado.
- `packages/auth/package.json` — script `test` dividido en dos invocaciones + `test:unit`/
  `test:integration` nuevos.
- `packages/auth/src/session.integration.test.ts` — nuevo, 3 tests.
- `packages/auth/README.md` — actualicé el estado (T5 done), la sección "por qué no tenía schema" para
  reflejar que ahora sí lo tiene, agregué una sección "Testing" documentando el comando/infra
  requerida y por qué son dos invocaciones, y moví el ítem T5 de "Deferred" a hecho. (No contaba como
  uno de los "pocos archivos" de código/test, es solo doc — pero lo listo para que quede trazado.)
- **Nada tocado** en `packages/contracts`, `apps/api`, `apps/web`, `apps/landing`,
  `packages/auth/src/env.ts`, `packages/auth/src/auth.test.ts`, `packages/auth/src/index.ts`,
  `packages/db/*`.

### Verificación ejecutada (resultados reales)

```bash
docker compose ps   # postgres + redis "healthy" (ya estaban arriba desde T1/T4)

cd packages/auth
bun run test
# → bun test src/env.test.ts src/auth.test.ts: 16 pass, 0 fail, 28 expect() calls
# → bun test src/session.integration.test.ts: 3 pass, 0 fail, 8 expect() calls
# (corrido dos veces seguidas: mismo resultado ambas veces — repetible)
bun x tsc --noEmit   # limpio

cd ../db
DATABASE_URL=postgres://user:password@localhost:5432/ally bun test        # 1 pass
DATABASE_URL=postgres://user:password@localhost:5432/ally bun x tsc --noEmit  # limpio

cd ../../apps/api
bun test             # 1 pass (sin cambios, no tocado en T5)
bun x tsc --noEmit   # limpio
```

`git status --short` (raíz del repo) tras T5: solo `packages/auth/package.json`,
`packages/auth/src/auth.ts` modificados + `packages/auth/src/session.integration.test.ts` sin
trackear (el `README.md` de `@ally/auth` también quedó modificado). Nada más.

### Decisiones/trade-offs (resumen)

- **Instancia `betterAuth()` auxiliar con `testUtils()` en vez de firmar la cookie a mano:** explicado
  arriba — `makeSignature` no es API pública, reimplementarla habría sido apostar a un detalle interno
  no versionado. `testUtils()` es la vía oficial y documentada (Context7 + confirmado en el paquete
  instalado) para este escenario exacto.
- **La fila `session` se crea vía la instancia auxiliar (a través del adapter), no vía
  `db.insert` directo** — es la única desviación del enunciado literal ("sembrar... session válida...
  vía @ally/db"). Justificación: un `db.insert` directo con un token elegido a mano no puede producir
  una cookie que `auth.api.getSession` acepte sin la firma HMAC (que no es replicable de forma segura/
  documentada). La fila sí termina siendo una fila real en Postgres, escrita a través del **mismo**
  adapter/schema que es objeto de este test, y se verifica independientemente por lectura directa
  (`db.query.session.findFirst`). El `user` y el `account` sí se sembraron 100% directo y sin
  intervención de better-auth, tal cual pedía el enunciado.
- **Split de `bun test` en dos invocaciones** en vez de tocar `auth.test.ts` — mantiene T3 intocado
  (fuera de mi alcance) a costa de una lista de archivos hardcodeada en el script; documentado como
  deuda menor en el README para cuando crezca la cantidad de tests unitarios.
- **README actualizado** seleccionado como el lugar para documentar "cómo correr el test de
  integración" en detalle, siguiendo el mismo patrón que T3/T4 (que ya documentaban ahí su propio
  setup/flujo), en vez de duplicarlo únicamente en este dev log.

### Confirmación explícita de scope

**Me detuve antes de T6.** No se tocó `@ally/contracts` (sin `AuthProvider`/`SessionUser`/
`SessionResponse`). No se montó nada en Hono/`apps/api` (sin rutas `/api/auth/*`, sin middleware de
sesión, sin `requireAuth`, sin `/me`). No se corrió ningún flujo OAuth real contra Google/Notion (ese
prerrequisito externo — registrar las apps OAuth — sigue pendiente y no bloqueó T5, tal como anticipaba
el arch doc).

## T6 — Contratos de sesión en `@ally/contracts`

**Qué:** define en `@ally/contracts` los contratos de **respuesta** que consumirá `GET /me` (T8) y,
después, el front: `AuthProvider`, `SessionUser` (con `linkedProviders`) y `SessionResponse`. **Solo
contratos de salida** — no se re-envuelve ningún endpoint de input de better-auth (login/callback), tal
como cierra §2.1 y §6 del arch doc.

### Archivos tocados (diff atómico — 1 package, 3 archivos)

- `packages/contracts/src/auth.ts` (nuevo) — los tres schemas + tipos inferidos.
- `packages/contracts/src/auth.test.ts` (nuevo, escrito **antes** que `auth.ts` — confirmado rojo:
  `Cannot find module './auth'` con los 9 tests fallando/erroreando antes de crear el archivo).
- `packages/contracts/src/index.ts` — barrel, agregada una línea: `export * from "./auth"`.
- **Nada tocado** en `apps/api`, `packages/auth`, `packages/db`, `apps/web`, `apps/landing` — confirmado
  con `git status --short` tras terminar (ver más abajo).

### Los schemas (Zod v4)

```ts
// AuthProvider — enum, fuente única del set de proveedores social.
export const AuthProvider = z.enum(["google", "notion"]);
export type AuthProvider = z.infer<typeof AuthProvider>;

// SessionUser — subset seguro de `user` + linkedProviders derivado de `account`.
export const SessionUser = z.object({
  id: z.string(),
  name: z.string(),
  email: z.email(),
  emailVerified: z.boolean(),
  image: z.string().nullable(),
  createdAt: z.iso.datetime(),
  linkedProviders: z.array(AuthProvider),
});
export type SessionUser = z.infer<typeof SessionUser>;

// SessionResponse — shape exacto que devuelve GET /me (T8).
export const SessionResponse = z.object({
  user: SessionUser,
  session: z.object({
    expiresAt: z.iso.datetime(),
  }),
});
export type SessionResponse = z.infer<typeof SessionResponse>;
```

**Campos de `user` expuestos vs. omitidos (y por qué):**

| Campo (tabla `user`, `packages/db/src/schema/auth.ts`) | ¿En `SessionUser`? | Razón |
|---|---|---|
| `id` | Sí | Es el tenant (`userId`), lo necesita el front. |
| `name`, `email`, `emailVerified`, `image` | Sí | Listados explícitamente en el arch doc §6. |
| `createdAt` | Sí | Listado explícitamente en el arch doc §6. |
| `updatedAt` | **No** | El arch doc NO lo lista en el field-set de `SessionUser` (§6, punto 2). No es sensible; omitido por fidelidad estricta al doc, no por seguridad. Agregar después es un cambio aditivo, no breaking. |
| (de `account`) `accessToken`/`refreshToken`/`idToken`/`accountId`/`scope` | **No** | Nunca se exponen — son las credenciales OAuth del proveedor (D3). Solo se deriva `linkedProviders: AuthProvider[]` (qué `providerId` tiene el usuario en sus filas `account`), nunca los tokens en sí. |
| `password` (columna default de better-auth en `account`, siempre `null` en este proyecto — social-only) | **No** | Irrelevante (social-only, `emailAndPassword` nunca configurado, T3). |

**`SessionResponse.session`:** deliberadamente minimal — solo `expiresAt` (para que el front sepa cuándo
forzar re-auth). El arch doc lo deja abierto (`{ expiresAt; ... }`); decidí **no** agregar `token`,
`ipAddress` ni `userAgent` de la tabla `session` — son datos de sesión server-side, exponerlos al
cliente no aporta nada útil (el token ya vive en la cookie `httpOnly`, no tiene sentido devolverlo
también en el body) y sería una superficie de fuga innecesaria. Documentado como decisión explícita, no
como omisión accidental.

**Por qué `z.iso.datetime()` para `createdAt`/`expiresAt`** (no `z.date()`): `SessionResponse` valida el
**body JSON** real que `GET /me` devuelve por HTTP — JSON no tiene tipo `Date`, así que lo que de verdad
llega es un string ISO serializado. `auth.$Infer.Session.user.createdAt` es un objeto `Date` en memoria
(server-side), pero el contrato de respuesta HTTP debe validar lo que efectivamente viaja por la red.
Confirmado contra el skill `zod` de este repo: `z.iso.datetime()` es la forma v4 (reemplaza
`z.string().datetime()`, deprecado).

### Test-first (rojo → verde)

`packages/contracts/src/auth.test.ts`, 9 tests, `bun:test` (`describe`/`it`/`expect`), sin red ni DB:

- `AuthProvider`: acepta `"google"`/`"notion"`; rechaza `"github"`.
- `SessionUser`: acepta un usuario válido (incluye `linkedProviders: []` vacío); acepta `image: null`;
  rechaza un objeto al que le falta un campo requerido (`email`); rechaza `linkedProviders` con un
  provider desconocido (`"github"`) — casteado a `unknown` a propósito en el test, porque el objetivo es
  probar el **rechazo en runtime** de un payload malformado tal como llegaría de la red, no un chequeo de
  tipos en compile-time (que ya lo bloquea el propio `AuthProvider` en el tipo `SessionUser`).
- `SessionResponse`: acepta el shape completo válido (`{ user, session }`); rechaza si falta el envelope
  `session`; rechaza si el `linkedProviders` anidado del `user` trae un provider desconocido (`"slack"`).

**Confirmación de rojo real:** corrí `bun test` con `auth.test.ts` escrito y `auth.ts` inexistente →
`error: Cannot find module './auth'`, 0 pass / 1 fail antes de crear el schema.

### Anti-deriva: el punto que **no** implementé tal como lo describe el arch doc — bloqueo real, señalado

El arch doc (§6, "Anti-deriva") y `01-tasks.md` (T6, acceptance criteria) piden un **test type-level**
de que `auth.$Infer.Session.user` es asignable a `SessionUser` — es decir, importar el tipo de sesión de
`@ally/auth` (que depende de `better-auth` y `@ally/db`) dentro de `@ally/contracts`.

Esto **choca directamente** con dos reglas explícitas de mi instrucción de tarea para T6: (1) `@ally/
contracts` debe quedar **sin dependencia de `better-auth` ni de `@ally/db`** — debe seguir siendo liviano
y consumible por el front (importar tipos de `@ally/auth`, aunque sea `import type`, crearía un edge de
tipos hacia un package que trae `Bun.SQL`/drivers de Postgres, exactamente lo que se quiere evitar en un
package que también consume `apps/web`); y (2) tengo prohibido tocar `packages/auth` en esta tarea (así
que tampoco pude poner el assertion del lado inverso, en `@ally/auth` importando `@ally/contracts`, que
habría sido la alternativa que respeta ambas reglas a la vez — dirección de dependencia `auth →
contracts`, no al revés).

**No lo resolví por mi cuenta silenciosamente.** En vez de violar una de las dos reglas explícitas (o
inventar una tercera opción no pedida), dejo esto señalado explícitamente para decisión humana:

- **Opción A (recomendada):** agregar el type-level assertion en `packages/auth` (p.ej.
  `packages/auth/src/session-contract.test-d.ts` o similar) como una tarea siguiente/paralela — ya
  depende de `better-auth` y puede importar `@ally/contracts` sin ciclos (`@ally/auth → @ally/contracts`
  es una dirección nueva pero no rompe nada; hoy `@ally/auth → @ally/db` únicamente). Requiere tocar
  `packages/auth`, fuera de mi alcance en T6 tal como me lo delimitaron (agregaría `@ally/contracts`
  como devDependency de tipos de `@ally/auth`).
- **Opción B:** aceptar que el anti-drift quede como disciplina manual (el `SessionUser` ya espeja
  campo-a-campo lo verificado end-to-end en T5 contra Postgres real) y no agregar el test type-level.
- **Opción C:** relajar la regla "sin dependencia" y permitir un `import type` puntual desde
  `@ally/contracts` hacia `@ally/auth` solo en el archivo de test (nunca en `src/auth.ts`), aceptando el
  edge de tipos a cambio del assertion. No lo hice porque la instrucción fue explícita y tajante en
  contra de esto.

Todo lo demás de T6 (los tres schemas Zod, sus tipos, el barrel, y los 9 tests runtime pedidos
explícitamente en mi instrucción de tarea) está implementado y verde.

### Contratos expuestos (para T7/T8 y futuros LLMs)

- `import { AuthProvider, SessionUser, SessionResponse } from "@ally/contracts"` — schemas Zod +
  `z.infer` types. `GET /me` (T8) debe devolver exactamente el shape de `SessionResponse` (usar
  `SessionResponse.parse(...)` o construir el objeto y validar en su propio test contra este schema).
- **`linkedProviders`** en `SessionUser` es responsabilidad de quien construya la respuesta (T8): se
  deriva agrupando las filas `account` del usuario por `providerId` (columna `packages/db/src/schema/
  auth.ts`) y mapeando a `AuthProvider[]` — este package solo valida el shape resultante, no lo calcula.
- **Nada de `@ally/contracts` importa `better-auth`/`@ally/db`/Drizzle** — sigue siendo consumible desde
  `apps/web` sin arrastrar código Bun-específico.

### Verificación ejecutada (resultados reales)

```bash
cd packages/contracts
bun test            # 9 pass, 0 fail, 11 expect() calls
bun x tsc --noEmit   # limpio (exit 0)

cd ../../apps/api
bun test             # 1 pass (sin cambios, no tocado en T6)

cd ../../packages/db
bun test             # 1 pass (sin cambios, no tocado en T6)
```

`git status --short` tras T6: solo `packages/contracts/src/index.ts` modificado +
`packages/contracts/src/auth.ts`/`auth.test.ts` sin trackear. Nada más — no toqué `packages/auth`,
`apps/api`, `apps/web`, `apps/landing`, ni `packages/db`.

### Decisiones/trade-offs (resumen)

- **`z.iso.datetime()` para fechas** — el contrato valida el body JSON HTTP real, no el objeto `Date`
  en memoria de better-auth.
- **`session` minimal (`{ expiresAt }`)** — decisión explícita de no exponer `token`/`ipAddress`/
  `userAgent`, aunque el arch doc dejaba la puerta abierta con "`...`".
- **`updatedAt` omitido de `SessionUser`** — fidelidad estricta al field-set que lista el arch doc, no
  una decisión de seguridad (no es sensible).
- **Anti-drift type-level test NO implementado** — bloqueo real por instrucciones contradictorias
  (ver sección de arriba); señalado explícitamente en vez de decidir unilateralmente.

### Confirmación explícita de scope

**Me detuve antes de T7.** No se montó nada en Hono/`apps/api` (sin rutas `/api/auth/*`, sin
`src/middleware/session.ts`, sin `require-auth.ts`, sin `/me`). No se tocó `packages/auth` ni
`packages/db`. No se tocó `apps/web`/`apps/landing`.

## T6 (follow-up) — Anti-deriva resuelto: Opción A

**Qué:** cierra el bloqueo que T6 dejó señalado explícitamente ("Anti-deriva: el punto que no
implementé..." arriba). Instrucción humana confirmada: implementar **Opción A** — el type-level
assertion vive en `packages/auth` (que ya depende de `better-auth` y ahora también de
`@ally/contracts`), nunca en `@ally/contracts` (que sigue sin depender de `better-auth`/`@ally/db`).
Dirección de dependencia nueva: `@ally/auth → @ally/contracts`. Sin ciclo: `@ally/contracts` no importa
nada de `@ally/auth`.

### Archivos tocados (diff atómico — 2 archivos)

- `packages/auth/package.json` — agregada `"@ally/contracts": "workspace:*"` a `dependencies`; el nuevo
  archivo de test sumado a `test:unit`/`test` (no a `test:integration` — no toca DB, ver por qué abajo).
- `packages/auth/src/session-user.contract.test.ts` (nuevo) — el assertion type-level. **Sin
  aserciones runtime** (no `it()`/`expect()`): solo necesita tipar limpio (`bun x tsc --noEmit`).
  `bun test` lo recoge igual (queda en "Ran N tests across M files" con 0 tests aportados) para
  confirmar que el módulo resuelve/compila como parte de la corrida normal.

### Por qué no es un `satisfies`/asignación directa y literal

`auth.$Infer.Session.user` (better-auth) **no** es literalmente asignable a `SessionUser`
(`@ally/contracts`) tal cual, por dos razones reales, ninguna es un bug:

1. **`createdAt` es `Date` en better-auth, `string` (ISO) en `SessionUser`.** Ya documentado en T6:
   `SessionUser` valida el body JSON que de verdad viaja por HTTP, no el objeto en memoria. Pero
   comparar los dos tipos tal cual haría fallar el compilador por una razón que no tiene nada que ver
   con una deriva real. El test aplica un mapeo `Serialized<T>` (`Date` → `string`) **antes** de
   comparar — modela lo que pasa de verdad al pasar por `c.json(...)` (Hono → `JSON.stringify` →
   `Date.prototype.toJSON()` = ISO string).
2. **`image` es opcional en better-auth (`string | null | undefined`), requerido en `SessionUser`
   (`string | null`, nunca `undefined`).** Es una simplificación deliberada del contrato de wire, no
   un bug de este test. El test aplica `NormalizeOptional<T>` (todas las keys `-?`, y si el tipo de un
   campo incluía `undefined`, lo reemplaza por `| null`) — esto **modela una obligación real para quien
   construya `GET /me` en T8**: tiene que hacer `image: user.image ?? null`, no puede reenviar
   `undefined` tal cual. Quedó documentado en el archivo mismo para que T8 no lo descubra a los
   golpes.
3. **`linkedProviders` se excluye a propósito** (`Omit<SessionUser, "linkedProviders">`) — no es un
   campo que better-auth infiera; se deriva de las filas `account` (ya documentado en T6). No es
   parte de lo que este test puede/debe vigilar.

Con esos dos mapeos (`Serialized` + `NormalizeOptional`) aplicados al lado better-auth, y
`linkedProviders` excluido del lado `@ally/contracts`, la asignación **sí** tipa limpio — confirmado
corriendo `bun x tsc --noEmit` en verde. Si un upgrade de better-auth cambia un nombre/tipo de campo
que `SessionUser` espeja (`id`/`name`/`email`/`emailVerified`/`image`/`createdAt`), esa línea deja de
tipar y `tsc` lo revienta ahí, no en producción.

### Por qué en `test:unit`, no en `test:integration`

Ambos imports (`import type { SessionUser } from "@ally/contracts"` y `import type { auth } from
"./auth"`) son **type-only** — se borran enteros en tiempo de compilación (`isolatedModules`/
`verbatimModuleSyntax`, ya activos en el `tsconfig.json` del package). Esto significa que el archivo
**nunca** dispara el `parseEnv(process.env)` eager de `auth.ts` en runtime — no necesita ninguna env
var seteada, ni DB. Corre limpio en cualquier proceso `bun test`, sin condición de carrera con
`auth.test.ts` (a diferencia de por qué T5 tuvo que separar `test:unit`/`test:integration` en dos
procesos).

### Verificación ejecutada

```bash
cd packages/auth
bun x tsc --noEmit     # limpio
bun run test
# → bun test src/env.test.ts src/auth.test.ts src/session-user.contract.test.ts: 16 pass, 0 fail
# → bun test src/session.integration.test.ts: 3 pass, 0 fail
```

(16 pass — igual que antes de este cambio: el archivo nuevo aporta 0 tests runtime, solo se compila.)

### Confirmación explícita de scope

Solo se tocó `packages/auth` (2 archivos). Nada en `apps/api`, `@ally/contracts`, `@ally/db`,
`apps/web`/`apps/landing`.

---

## T7 — Montar better-auth en Hono + middleware de sesión

**Qué:** expone `/api/auth/*` (incluidos los callbacks OAuth, que caen dentro del wildcard) por HTTP en
`apps/api`, y agrega el middleware que puebla `c.get("user")`/`c.get("session")` en cada request — **sin
bloquear** (el guard 401 es `requireAuth`, T8, explícitamente fuera de esta tarea, no implementado).

### Investigación previa (Context7, better-auth 1.6.23 — no de memoria)

Consulté `/better-auth/better-auth` (doc `docs/integrations/hono.mdx`) para el patrón exacto. Confirma
literal lo que ya anticipaba el arch doc:

```ts
const app = new Hono<{
  Variables: { user: typeof auth.$Infer.Session.user | null; session: typeof auth.$Infer.Session.session | null }
}>();

app.use("*", async (c, next) => {
  const session = await auth.api.getSession({ headers: c.req.raw.headers });
  if (!session) { c.set("user", null); c.set("session", null); await next(); return; }
  c.set("user", session.user);
  c.set("session", session.session);
  await next();
});

app.on(["POST", "GET"], "/api/auth/*", (c) => auth.handler(c.req.raw));
```

La doc de better-auth usa `@hono/node-server`'s `serve(app)` para levantar — **no aplica acá**: `apps/api`
sirve nativo en Bun (`src/index.ts`, `export default { fetch: app.fetch, port }`, ya de T2), así que solo
tomé la forma del `app`/middleware/mount, no el arranque. También confirmé (mismo doc) el listado completo
de rutas por default de better-auth (`/sign-in/social`, `/callback/:id`, `/get-session`, `/sign-out`,
`/list-accounts`, etc.) — usé `/get-session` como la "ruta conocida" del test de montaje porque no requiere
ningún body/roundtrip para responder `!= 404`.

### Archivos tocados/creados (diff atómico)

- `apps/api/package.json` — `"@ally/auth": "workspace:*"` a `dependencies` (el middleware y el mount la
  importan en producción); `"@ally/db": "workspace:*"` y `"better-auth": "^1.6.23"` a `devDependencies`
  (**solo** las usa el test de la sección siguiente, para sembrar una sesión real — igual patrón que T5 en
  `packages/auth`; nada de código de producción en `apps/api` importa `@ally/db` directamente todavía).
- `apps/api/.env.example` (nuevo, commiteado) — documenta **todas** las vars que `@ally/auth` valida
  fail-fast (`BETTER_AUTH_SECRET`/`URL`, `TRUSTED_ORIGINS`, `GOOGLE_*`/`NOTION_*`) **más `DATABASE_URL`**
  (necesaria porque `@ally/db` se importa transitivamente vía `@ally/auth`, y Bun autocarga `.env` desde
  el cwd del proceso — `apps/api` acá, no `packages/auth`/`packages/db`). Ningún valor real.
- `apps/api/.env` (creado localmente para mi propia verificación — **NO commiteado**, cae bajo
  `.gitignore: .env`/`.env.*`; confirmado con `git check-ignore -v`. Mismo patrón que T1 con
  `packages/db/.env`: "cada dev debe crear el suyo copiando `.env.example`"). `DATABASE_URL` apunta al
  Postgres real de T1 (`postgres://user:password@localhost:5432/ally`) — mismo valor que
  `packages/db/.env`/`packages/auth`'s test de integración (T5), no un placeholder inerte, porque los
  tests de este mismo paquete necesitan Postgres real para sembrar sesiones (ver más abajo).
  `BETTER_AUTH_SECRET` es un secreto generado localmente (`openssl rand -base64 32`), no el mismo de
  ningún otro `.env` — no hace falta que coincida entre paquetes, cada uno valida su propia sesión con su
  propio secreto en sus propios tests.
- `apps/api/src/middleware/session.ts` (nuevo) — `sessionMiddleware` + `type SessionVariables`.
- `apps/api/src/middleware/session.test.ts` (nuevo, test-first — confirmado rojo:
  `error: Cannot find module './session'` antes de crear `session.ts`).
- `apps/api/src/app.ts` (modificado) — tipado `Hono<{ Variables: SessionVariables }>`, cadena
  `.use("*", sessionMiddleware).route("/health", health).on(["POST","GET"], "/api/auth/*", ...)`.
- `apps/api/src/app.test.ts` (modificado) — 2 tests nuevos (mount `!= 404` en ruta real de better-auth;
  404 en una ruta bajo `/api/auth/*` que better-auth no posee, para probar que el wildcard no se traga
  todo indiscriminadamente).

### El middleware (`apps/api/src/middleware/session.ts`)

```ts
export type SessionVariables = {
  user: Session["user"] | null;
  session: Session["session"] | null;
};

export async function sessionMiddleware(c: Context<{ Variables: SessionVariables }>, next: Next) {
  try {
    const result = await auth.api.getSession({ headers: c.req.raw.headers });
    c.set("user", result?.user ?? null);
    c.set("session", result?.session ?? null);
  } catch {
    c.set("user", null);
    c.set("session", null);
  }
  await next();
}
```

**Solo lee y puebla — no bloquea.** `null` es un resultado normal (usuario anónimo), no un error. El
`catch` cubre exactamente el caso que pide el arch doc §5/§7 ("si `getSession` falla, degrada a `null`,
no 500") — probado con un test que manda un `Cookie` con un token con formato inválido (ver abajo).

### El montaje (`apps/api/src/app.ts`)

```ts
export const app = new Hono<{ Variables: SessionVariables }>()
  .use("*", sessionMiddleware)
  .route("/health", health)
  .on(["POST", "GET"], "/api/auth/*", (c) => auth.handler(c.req.raw));
```

**Orden importa y es deliberado:** Hono compone los handlers que matchean una ruta **en el orden en que
se registraron**, sea `.use`/`.get`/`.on`. Si `sessionMiddleware` se registrara después de una ruta, esa
ruta nunca lo vería ejecutar antes de su propio handler. Por eso `.use("*", sessionMiddleware)` va
**primero** en la cadena — se aplica también a `/api/auth/*` (igual que el ejemplo oficial de better-auth,
que también registra su middleware antes del mount), no solo a rutas de dominio futuras.

`/api/auth/*` se monta **directo en el root app**, no como sub-app de dominio (a diferencia de
`/health`) — better-auth es dueño y valida sus propias rutas internamente (arch doc §2, punto 1); no hay
nada que envolver. `auth.handler` es `(Request) => Promise<Response>`, por eso recibe `c.req.raw`
directo.

### Tests — qué prueban y cómo

**`apps/api/src/app.test.ts`** (extiende el archivo de T2, no lo reemplaza):
- `GET /health` → sigue en 200 (sin cambios, T2).
- `GET /api/auth/get-session` (sin cookie) → `!= 404` (confirma el montaje; better-auth responde `200`
  con body `null`, verificado también manualmente con `curl`, ver abajo).
- `GET /api/auth/this-route-does-not-exist` → `404` (confirma que el wildcard no oculta rutas reales
  que better-auth no posee — better-auth mismo devuelve 404 para rutas que no reconoce dentro de su
  propio namespace).

**`apps/api/src/middleware/session.test.ts`** (requiere Postgres real de T1 — mismo patrón de siembra
que T5 en `packages/auth/src/session.integration.test.ts`, adaptado): una app Hono standalone y separada
de la `app` de producción (`probeApp`), que cablea **solo** `sessionMiddleware` + una ruta de diagnóstico
que expone `c.get("user")`/`c.get("session")` — deliberadamente **no** se agregó ninguna ruta de
inspección a la `app` real (`GET /me` es de T8, no de acá). 3 tests:
1. Sin cookie → `user`/`session` `null`.
2. Con cookie de sesión sembrada y firmada (vía `user`/`account` insertados directo con `@ally/db` +
   instancia `betterAuth()` auxiliar con `testUtils()`, exactamente el patrón de T5, mismo motivo:
   `better-auth` no expone públicamente cómo firma la cookie) → `user.id`/`user.email`/`session.userId`
   pobla correctamente.
3. Cookie con token de sesión con formato inválido → la llamada a `getSession` termina en el `catch` del
   middleware, la respuesta sigue siendo `200` (no 500) y `user`/`session` quedan en `null` — prueba el
   camino de degradación explícito del arch doc.

Teardown (`afterAll`) borra el usuario sembrado vía `testCtx.test.deleteUser(...)`; `ON DELETE CASCADE`
se lleva `account`/`session`. Verificado con `psql` tras correr la suite (2 veces seguidas): 0 filas
`t7-seed-%` en `user`, 0 filas en `account`/`session` en total.

### Por qué `apps/api` no necesitó separar `test`/`test:integration` (a diferencia de `packages/auth`)

`packages/auth` tuvo que separar en dos invocaciones `bun test` porque dos archivos competían por los
**mismos nombres de variable de entorno con valores `??=` distintos** (T3's `auth.test.ts` esperaba
`ally_test`/`dummy-secret-value-not-real`; T5's integration test esperaba el Postgres real). Acá no hay
esa carrera: **ambos** archivos de test de `apps/api` (`app.test.ts`, `middleware/session.test.ts`) leen
las **mismas** vars desde el **mismo** `apps/api/.env` real (no hay ningún `??=` compitiendo con otro
valor) — así que un solo `bun test` sin split alcanza. Documentado acá para que quien agregue el próximo
test de `apps/api` no reintroduzca sin necesidad el patrón de split de `packages/auth`.

### Verificación manual HTTP real ejecutada (no solo tests)

```bash
cd apps/api && bun run src/index.ts &
curl -i http://localhost:3000/health                     # 200 {"status":"ok"}
curl -i http://localhost:3000/api/auth/get-session        # 200, body: null
curl -i http://localhost:3000/api/auth/does-not-exist     # 404
# proceso matado, puerto 3000 liberado (confirmado con lsof -i :3000 → vacío)
```

### Contratos expuestos (para T8 y futuros LLMs)

- `apps/api/src/app.ts` exporta `app`/`AppType` con `Variables: SessionVariables` ya tipado — **toda**
  ruta futura montada en este `app` (incluida `/me` en T8) ve `c.get("user")`/`c.get("session")`
  tipados sin casts.
- `apps/api/src/middleware/session.ts` exporta `sessionMiddleware` (ya cableado, T8 no necesita
  tocarlo) y `type SessionVariables` (T8 debe reusar este tipo, no inventar uno nuevo, para el guard
  `requireAuth`).
- Base de auth confirmada operativa por HTTP: `/api/auth/*` → `auth.handler`. `GET|POST
  /api/auth/get-session` responde (no hace falta reimplementarlo en dominio).
- **D3 sigue intacto:** nada de esta tarea toca `getAccessToken` ni expone tokens de proveedor por HTTP.

### Decisiones/trade-offs (resumen)

- **`@ally/db`/`better-auth` como `devDependencies` de `apps/api`, no `dependencies`:** solo las usa el
  test de siembra; ningún código de producción en `apps/api` las importa todavía. Se vuelven
  dependencias de producción reales recién si/cuando código de dominio futuro necesite `@ally/db`
  directo (la topología del arch doc anticipa `apps/api → @ally/auth, @ally/db, @ally/contracts`, pero
  T7 no ejerce esa segunda dependencia en runtime).
- **`probeApp` standalone en el test, no una ruta agregada a la `app` real:** evita que T7 filtre una
  ruta de diagnóstico al surface HTTP real antes de que T8 decida el contrato real de `/me`.
- **`apps/api/.env` con `DATABASE_URL` real (no un placeholder tipo `ally_test`):** a diferencia de
  `packages/auth/src/auth.test.ts` (que no necesita DB real y usa un nombre de DB inexistente a
  propósito), acá el middleware test sí necesita Postgres real para sembrar/leer sesiones — así que el
  `.env` de `apps/api` apunta al Postgres real de T1 desde el vamos.

### Confirmación explícita de scope — me detuve antes de T8

**No se implementó ningún guard `requireAuth` (sin `src/middleware/require-auth.ts`).** **No se
implementó `GET /me` (sin `src/routes/me.ts`, sin tocar `@ally/contracts` desde `apps/api`).** No se
tocó `apps/web`/`apps/landing`. `packages/db`/`packages/contracts` no se tocaron en esta tarea (T7),
solo se usan como dependencias de test ya existentes.

---

## T8 — Guard `requireAuth` + ruta protegida `GET /me` (tenancy)

**Qué:** última tarea de la cadena. Materializa el punto donde nace la **tenancy** (`userId`) y expone
el primer (y único, en este planning) endpoint protegido, `GET /me`, que valida la cadena completa
`sessionMiddleware (T7) → requireAuth (T8) → handler`.

### Archivos tocados/creados (diff atómico)

- `apps/api/src/middleware/require-auth.ts` (nuevo) — el guard.
- `apps/api/src/middleware/require-auth.test.ts` (nuevo, test-first — confirmado rojo: `error: Cannot
  find module './require-auth'` antes de crear el archivo).
- `apps/api/src/routes/me.ts` (nuevo) — `GET /me`.
- `apps/api/src/routes/me.test.ts` (nuevo, test-first — confirmado rojo: `404` en vez de `401`/`200`
  antes de montar `/me` en `app.ts`).
- `apps/api/src/app.ts` (modificado, 2 líneas) — import de `me` + `.route("/me", me)` en la cadena.
- `apps/api/package.json` (modificado) — `@ally/db` pasa de `devDependencies` a `dependencies` (ahora
  `me.ts` lo importa en producción, no solo los tests) y se agrega `@ally/contracts` a `dependencies`
  (no estaba listada en absoluto). `better-auth` se queda en `devDependencies` (solo lo usa el test de
  siembra, igual que T7).
- `pnpm-lock.yaml` — mecánico, por el `pnpm install` que resuelve el nuevo edge `apps/api → @ally/contracts`.
- **Nada tocado** en `packages/auth`, `packages/db`, `packages/contracts`, `apps/web`, `apps/landing`.

### El guard (`apps/api/src/middleware/require-auth.ts`)

```ts
export type AuthVariables = SessionVariables & { userId: string };

export const requireAuth = createMiddleware<{ Variables: AuthVariables }>(async (c, next) => {
  const user = c.get("user");
  if (!user) {
    return c.json({ error: "Unauthorized" }, 401);
  }
  c.set("userId", user.id);
  await next();
});
```

- **No reimplementa la lectura de sesión.** Solo lee `c.get("user")`, ya poblado (o `null`) por
  `sessionMiddleware` (T7), que corre antes en la cadena de `app.ts` (`.use("*", sessionMiddleware)` va
  primero). Esto es exactamente lo que pedía la instrucción de tarea.
- **Shape de error consistente:** `{ error: "Unauthorized" }`, `401`, vía `c.json(...)` directo (no
  `HTTPException` + `app.onError`) — no había ningún error handler centralizado en el repo todavía y
  agregar uno ahora habría sido un cambio fuera del alcance atómico de T8 (T2 explícitamente dejó
  `app.onError` diferido "para cuando haya rutas que puedan fallar de verdad" — ahora hay una, pero el
  guard resuelve su propio 401 sin necesitar esa infraestructura). Documentado como decisión, no omisión:
  si más adelante se agrega `app.onError`/`HTTPException` centralizados, este shape (`{ error: string }`)
  es el precedente a seguir para consistencia.
- **Usa `createMiddleware<{ Variables }>` de `hono/factory`** (patrón confirmado vía Context7 contra
  `docs/context-api.md`/`docs/routing-patterns.md` de Hono — "Chaining Multiple Handlers for
  Authentication and Authorization" es literalmente este caso: middleware que hace `c.set` de una
  variable nueva tras validar una existente).
- **Por qué `AuthVariables` extiende `SessionVariables` en vez de definir su propio tipo desde cero:**
  reusa el tipo de T7 tal cual pide la instrucción ("reusá `SessionVariables`... no inventes uno nuevo").

### La ruta (`apps/api/src/routes/me.ts`)

`me` es su propio sub-Hono (`new Hono<{ Variables: AuthVariables }>()`), igual patrón que `health.ts` —
mismo archivo aplica `.use("*", requireAuth)` y `.get("/", handler)` **en la misma cadena de métodos**,
así el handler ve `c.get("userId")` tipado sin casts (ambos, guard y handler, comparten el mismo `Env`
del sub-app; a diferencia de pasar el guard como argumento de un solo `app.get(path, mw, handler)`,
donde la inferencia de tipos de Hono entre argumentos de un mismo overload no está garantizada de forma
estable — se evitó apostar a eso). Se monta en `app.ts` vía `.route("/me", me)`, igual que `/health`:
Hono no exige que el `Env` del sub-app coincida con el del root app (ya lo prueba `health.ts`, que ni
siquiera tipa `Variables`), y las variables que puso `sessionMiddleware` en el contexto compartido siguen
visibles dentro del sub-app en runtime.

**Construcción del `SessionResponse` (las dos transformaciones documentadas en
`packages/auth/src/session-user.contract.test.ts`, T6 anti-deriva):**

```ts
const user = c.get("user")!;      // no-null: requireAuth ya devolvió 401 si faltaba
const session = c.get("session")!; // sessionMiddleware siempre setea ambos juntos (T7)
...
image: user.image ?? null,                 // transformación 1: opcional -> null
createdAt: user.createdAt.toISOString(),   // transformación 2: Date -> string ISO
```

- El `!` sobre `c.get("user")`/`c.get("session")` está documentado en el código: es una garantía real
  de runtime (el guard ya cortó si `user` era `null`; `sessionMiddleware` siempre setea `user`/`session`
  juntos desde el mismo resultado de `auth.api.getSession`), no una aserción ciega — el tipo de
  `SessionVariables` se mantiene nullable a propósito porque es compartido por toda la app (rutas
  públicas también lo ven), así que en cualquier ruta *detrás* del guard el `!` es correcto y necesario.

**Derivación de `linkedProviders`:**

```ts
const KNOWN_PROVIDERS = new Set(AuthProvider.options); // ["google","notion"] — fuente única (@ally/contracts)

const accountRows = await db.query.account.findMany({
  where: (account, { eq }) => eq(account.userId, userId),
  columns: { providerId: true },
});

const linkedProviders = [...new Set(accountRows.map((row) => row.providerId))].filter(
  (providerId): providerId is AuthProvider => KNOWN_PROVIDERS.has(providerId as AuthProvider),
);
```

- Consulta `account` vía `@ally/db` (API relacional de Drizzle, mismo estilo `(account, { eq }) => ...`
  usado en T5/T7), proyectando **solo** `providerId` (`columns: { providerId: true }`) — ninguna columna
  de token sale nunca de esta query hacia la respuesta HTTP (D3 intacto).
- Dedupe (`Set`) + filtro contra `AuthProvider.options` (el enum Zod de `@ally/contracts`, no una lista
  hardcodeada) — si `account.provider_id` tuviera algún día un valor fuera de `google`/`notion` (dato
  corrupto o un provider agregado a la tabla sin actualizar el enum), se descarta en vez de tirar un 500
  al validar contra `SessionResponse`.

**Validación final:** `SessionResponse.parse({...})` antes de `c.json(body)` — si la construcción de
arriba tuviera un error de shape, el test lo detecta como una excepción no capturada (500), no como un
body silenciosamente incorrecto. `AppType` (tipado end-to-end) sigue intacto: `me` usa métodos
encadenados, igual que exige el patrón de `hono-bun`.

### Tests — qué prueban y cómo

**`apps/api/src/middleware/require-auth.test.ts`** (2 tests, sin DB): un `probeApp` standalone que fake
el paso previo de `sessionMiddleware` (un middleware trivial que setea `user`/`session` desde un header
de test, `x-fake-user-id`) — prueba el guard **en aislamiento**, sin depender de Postgres ni de una
sesión real firmada. Cubre: sin `user` en contexto → `401` + `{ error: "Unauthorized" }`; con `user` →
sigue y expone `userId`.

**`apps/api/src/routes/me.test.ts`** (2 tests, requiere Postgres real de T1 — mismo patrón de siembra que
T5/T7): corre contra la `app` real de producción (`apps/api/src/app.ts`), no un probe app, porque es la
superficie HTTP real que agrega T8.
1. `GET /me` sin cookie → `401` + `{ error: "Unauthorized" }`.
2. Siembra un `user` + un `account` (`providerId: "google"`) directo vía `@ally/db`; mintea una cookie de
   sesión válida con la instancia `betterAuth()` auxiliar + `testUtils()` (igual patrón que T5/T7 —
   `better-auth` no expone públicamente cómo firma la cookie); `GET /me` con esa cookie → `200` +
   body que **pasa `SessionResponse.parse(...)`**, con `linkedProviders === ["google"]` (refleja
   exactamente el único `account` sembrado), `image === null`, `createdAt` como string (verificado en el
   JSON crudo antes de parsear, no solo en el tipo).

Teardown (`afterAll` → `testCtx.test.deleteUser(seededUserId)`) igual que T5/T7; verificado con `psql`
tras correr la suite (dos veces seguidas): `0` filas `t8-seed-%` en `user`, `0` en `account`/`session`.

### Verificación ejecutada (resultados reales)

```bash
docker compose ps   # postgres + redis "healthy" (sin cambios desde T1)

cd apps/api
bun test
# → 10 pass, 0 fail, 27 expect() calls, 4 archivos (corrido 2 veces seguidas: mismo resultado, repetible)
bun x tsc --noEmit   # limpio

cd ../../packages/db && bun test && bun x tsc --noEmit          # 1 pass, limpio
cd ../contracts && bun test && bun x tsc --noEmit                # 9 pass, limpio
cd ../auth && bun run test && bun x tsc --noEmit                 # 16 pass + 3 pass, limpio
```

**Verificación manual HTTP real ejecutada** (no solo tests): levanté `bun run src/index.ts` y:

```bash
curl -i http://localhost:3000/me
# → 401 {"error":"Unauthorized"}
curl -i http://localhost:3000/health
# → 200 {"status":"ok"}   (sanity — nada roto)
```

Proceso matado al terminar, puerto 3000 liberado (`lsof -i :3000` → vacío). `psql` confirmó `0` filas
huérfanas de los tests (`select count(*) from "user" where email like 't8-seed-%'` → `0`; igual en
`account`/`session`).

`git status --short` tras T8: `apps/api/package.json`, `apps/api/src/app.ts`, `pnpm-lock.yaml`
modificados; `apps/api/src/middleware/require-auth.ts`/`.test.ts`, `apps/api/src/routes/me.ts`/`.test.ts`
sin trackear. Nada tocado en `packages/*`, `apps/web`, `apps/landing`.

### Cómo verificar `/me` manualmente

```bash
docker compose up -d                       # si no estaba arriba
cp apps/api/.env.example apps/api/.env     # si no existe ya, y completar valores locales
cd apps/api && bun run --hot src/index.ts  # o: pnpm --filter api dev

# Sin sesión:
curl -i http://localhost:3000/me
# Esperado: HTTP 401, body {"error":"Unauthorized"}

# Con sesión: no hay login social real disponible aún (apps OAuth de Google/
# Notion no registradas — prerrequisito externo pendiente). Para probar /me
# con una sesión real hace falta o (a) registrar esas apps y completar un
# login real vía navegador, o (b) sembrar una sesión de la misma forma que
# los tests (ver apps/api/src/routes/me.test.ts) contra una instancia
# corriendo, p.ej. desde un script/REPL de Bun.
```

### Decisiones/trade-offs (resumen)

- **`{ error: "Unauthorized" }` en vez de `HTTPException`/`app.onError`:** más simple, no requiere
  infraestructura nueva fuera de alcance; documentado como el precedente de shape si se centraliza el
  manejo de errores más adelante.
- **`me` como su propio sub-Hono con guard y handler en la misma cadena de métodos:** evita apostar a la
  inferencia de tipos de Hono entre argumentos separados de un mismo `app.get(path, mw, handler)`; sigue
  el mismo patrón ya establecido por `health.ts`.
- **`@ally/db` pasa de `devDependency` a `dependency` de `apps/api`:** es la primera vez que código de
  producción (no solo tests) de `apps/api` importa `@ally/db` directamente — exactamente el momento que
  el arch doc anticipaba (`apps/api → @ally/auth, @ally/db, @ally/contracts`, §5).
- **Filtro de `linkedProviders` contra `AuthProvider.options`** (no una lista hardcodeada) — mantiene
  `@ally/contracts` como fuente única del set de proveedores, tal como documenta T6.

### Estado final: MVP de auth API-side (T1–T8) — COMPLETO

Las 8 tareas de `01-tasks.md` están implementadas, testeadas (`bun test` verde en los 4 packages/apps
tocados: `apps/api`, `@ally/auth`, `@ally/db`, `@ally/contracts`) y con `tsc --noEmit` limpio en los 4.
La cadena completa funciona de punta a punta contra Postgres real (sin roundtrip OAuth real, por el
prerrequisito externo pendiente — ver abajo):

`sessionMiddleware (T7)` puebla `user`/`session` en cada request → `requireAuth (T8)` corta con `401`
si no hay `user`, o expone `userId` (el tenant) → `GET /me (T8)` devuelve `SessionResponse` con
`linkedProviders` derivado de `account`.

**Explícitamente fuera de alcance de este planning (documentado también en `00-architecture.md` §8):**

1. **E2E OAuth real (Google/Notion) bloqueado por un prerrequisito externo no técnico:** registrar las
   apps OAuth de Google y Notion (`GOOGLE_CLIENT_ID`/`SECRET`, `NOTION_CLIENT_ID`/`SECRET` reales, redirect
   URIs `http://localhost:3000/api/auth/callback/{google,notion}`). Sin esto, nadie puede loguearse de
   verdad vía navegador — todos los tests de este planning (T5/T7/T8) siembran sesiones directamente
   porque Google/Notion no son testeables en unit tests, tal como anticipaba el arch doc desde el inicio.
2. **`apps/web`** — ningún botón de login social, cliente `better-auth/client`, guard de ruta en el SPA.
   Fuera de lane desde el arch doc (Rev 2, §1: "apps/web queda fuera de este planning").
3. **La capa de connectors** (ingesta Notion/Google Drive, su propio OAuth) — D3 dejó la decisión tomada
   (grants separados, login identidad-only) pero no se implementó nada de eso acá.
4. **Rate-limiting sobre Redis, 2FA, passkeys, magic link, orgs/RBAC, billing/`user_plan`** — post-MVP,
   tal como cierra §7/§8 del arch doc.
5. **`app.onError`/`HTTPException` centralizados** — el guard resuelve su propio 401 sin esa
   infraestructura (ver decisión arriba); si una ruta de dominio futura necesita manejo de errores más
   rico, es un cambio aditivo, no un rework de lo que T8 entrega.

**Nada más queda pendiente de este planning.** El siguiente paso natural (fuera de este alcance) es que
el usuario registre las apps OAuth externas para el E2E manual real, y que `code-reviewer` revise la
rama completa T1–T8 antes de cualquier commit/merge.
