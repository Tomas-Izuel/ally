# ally — AUTH (API-side): development log (backend)

> Escrito por `backend-engineer`. Consume `00-architecture.md` (Rev 2) y `01-tasks.md`.
> **Este log cubre únicamente T1 y T2.** Detenido a propósito antes de T3 por instrucción explícita —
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

## Estado y próximos pasos

**Detenido intencionalmente después de T2**, por instrucción explícita, para revisión humana antes de
continuar con T3 (`@ally/auth` — better-auth + social providers). No se tocó ningún archivo de
`packages/contracts`, `packages/intelligence`, ni `apps/web`/`apps/landing`.

Infra de T1 (`docker compose`) quedó **corriendo** (`ally-postgres-1`, `ally-redis-1`, ambos healthy) para
que quien retome T3+ no tenga que levantarla de nuevo — se puede bajar con `docker compose down` (o
`down -v` para borrar los volúmenes) cuando ya no se necesite.
