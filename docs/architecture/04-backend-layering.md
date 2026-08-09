# ally — ADR 04: Capas del backend (controller → service → db)

> Estado: **decisión cerrada del usuario, formalizada**. Autor: software-architect. **No contiene código de
> aplicación** (solo firmas/shapes en prosa). Fecha: 2026-08-09.
> Ámbito: `apps/api` (Bun + Hono v4) y su relación con `packages/*` (en particular `@ally/db`). Skill de
> referencia: `hono-bun`.
> Detonante: el slice del connector de Notion (rama `feat/notion-connector`) quedó con **lógica de negocio en
> los handlers de Hono**. Esta ADR fija la convención; el refactor va en §8. **R1–R4 ya están implementados**
> (ver §8) — este doc describe la **realidad del código**, no una aspiración.

---

## 0. Veredicto y decisiones cerradas (fuente de verdad)

> Evalué la dirección del usuario como architect, no como yes-man. **Veredicto: es correcta y la formalizo.**
> El fundamento no es estético: el arch doc del connector (§5.7, D-C) exige que el flujo de `sync` sea
> **reutilizable por un worker async futuro**. Eso, por sí solo, obliga a una unidad de orquestación
> **Hono-free** — sin importar preferencias de estilo. La capa de servicio es la forma mínima de cumplirlo.

### ⚠️ Esta revisión SUPERA a la anterior en DOS puntos (constancia explícita)

1. **NO hay capa store/repository, y NO hay "query-functions llamadas desde el router".** La revisión previa
   introducía `*.queries.ts` (funciones de lectura planas invocadas por el route) y dejaba ambigüedad sobre si
   existía un store/repository sobre Drizzle. **Se elimina esa figura.** Los **reads van por el mismo camino que
   los writes**: `router → service → db`, como **funciones dentro del único service agnóstico del feature**
   (`connectors.service.ts`, §4) — **no** un "read service" aparte. No hay `*.queries.ts`, no hay repository, no
   hay acceso directo del router a la persistencia.
2. **Los services SÍ acceden a `@ally/db` (Drizzle) directamente.** La revisión previa decía que `deps.ts` era
   *"el único módulo del lado-app que importa `@ally/db`"*. **Eso era falso y se corrige aquí:** la DB *es* la
   capa de persistencia; los services importan `@ally/db` (`schema`) y `drizzle-orm` y ejecutan sus queries y
   transacciones ahí mismo. El código ya funciona así (`sync.service.ts`, `disconnect.service.ts`,
   `notion/connect.service.ts` importan `@ally/db`).

### Decisiones cerradas

1. **Tres capas por feature (unidad):** **controller (router) → service → db**. `db` = el package `@ally/db`
   (conexión, cliente Drizzle, `schema`, tipos). No hay nada entre el service y `@ally/db`.
2. **El router nunca importa `@ally/db` ni `drizzle-orm`** — ni para reads ni para writes. Solo llama services y
   mapea a HTTP.
3. **El service es Hono-free** (no importa `hono`/`Context`) y **es dueño de la transacción**. Accede a la
   persistencia directamente vía `@ally/db` (Drizzle).
4. **Sin repository/store.** Lo genérico de plumbing (conexión, cliente, tipos, `schema`) vive en `@ally/db`; lo
   específico de dominio (queries, transacciones, orquestación) vive en los services.
5. **Errores:** dominio tipado (`DomainError`: `NotFound`/`Forbidden`/`Conflict`/`DomainValidation` en
   `lib/errors.ts`) + `app.onError` central que mapea a status. Los services lanzan; el router no ramifica por
   status.
6. **Tenancy:** el helper `findOwnedUserConnector` (Hono-free, devuelve `null`) lo invocan los **services**, que
   lanzan `NotFound` (→ 404 uniforme, no-enumeración). El param de tenant **no** se valida con un `zValidator`
   que devuelva 400 (rompería la no-enumeración).
7. **`zValidator`:** estándar para input con body/query real. En el slice actual del connector casi no aplica
   (path params excluidos por tenancy; el callback tiene query params condicionales). Aplica **plenamente en el
   próximo slice** (§5).
8. **Enforcement (§7):** lint prohíbe `@ally/db`/`drizzle-orm` en `**/routes.ts` y `hono*` en `**/*.service.ts`.
   Los services **sí** pueden importar `@ally/db`.

---

## 1. Las tres capas

```
HTTP request
  │
  ▼
controller / router  (*/routes.ts, Hono)
  │   borde HTTP: requireAuth · validación de input (zValidator) · verificación de state/CSRF ·
  │   parseo de params · llamada al service · mapeo de resultado/errores a HTTP (status + c.json/redirect,
  │   incluido el .parse del contrato de SALIDA). NO importa @ally/db ni drizzle-orm.
  ▼
service  (*.service.ts, Hono-free)
  │   lógica de negocio + orquestación · dueño de la transacción (db.transaction) ·
  │   ownership → throw NotFound · funciones puras (discoverSubjects) · connector-core ports.
  │   Accede a la persistencia DIRECTO vía @ally/db (Drizzle). Devuelve objeto de dominio plano.
  ▼
db  (@ally/db)
      capa de persistencia: cliente Drizzle · schema · tipos. Sin repository encima.
```

**No hay una cuarta capa ni una capa lateral.** El proyecto es chico; un repository sobre Drizzle sería
ceremonia sin beneficio (Drizzle ya es un acceso a datos idiomático y tipado). Las piezas ya separadas del
slice se conservan y el service las orquesta: `connector-core` (ports `Connector`/`SecretStore` + adapters),
`discoverSubjects` (pura, `notion/discover.ts`), `ownership.ts` (`findOwnedUserConnector`), `registry.ts`
(`resolveConnector`), `notion/index.ts`, `state.ts`.

---

## 2. Controller / router (`*/routes.ts`) — solo el borde HTTP

**Hace, y solo esto:**
1. **Auth** — middleware `requireAuth`; `c.get("userId")` es el tenant.
2. **Validación de input** — `zValidator("query"|"json", …)` para input real, leído con `c.req.valid(...)`.
   **Excepción de correctitud:** el path param de tenant (`:userConnectorId`) **no** se valida con un
   uuid-`zValidator` que devuelva 400 — rompería la no-enumeración (un id malformado debe ser indistinguible de
   "no existe" → 404, no 400). Su validación de shape vive en `findOwnedUserConnector`, dentro del service.
3. **Verificación de state/CSRF** — es un chequeo de boundary/auth, no de negocio → se queda acá (p.ej. el
   `verifyState` + userId-match del callback de Notion, y los cortes `error=`/`Missing state`/`Missing code`).
4. **Parseo de params** y **wiring**: pasa `connectorDeps` (de `deps.ts`) + el input al service.
5. **Mapeo a HTTP:** valida el **contrato de SALIDA** y serializa (`SyncResult.parse(...)` /
   `SubjectCandidatesResponse.parse(...)` / `ConnectorSummary.parse(...)` → `c.json(...)`; `c.redirect(url, 302)`).
   Los errores **no** se mapean acá: burbujean a `app.onError`.

**NO hace:** importar `@ally/db`/`drizzle-orm`, ownership, transacciones, orquestación de dominio, queries o
`map` de persistencia, branching de status por tipo de error, ni construir connectors/secret-stores inline.

---

## 3. Service (`*.service.ts`) — negocio, orquestación, persistencia y transacción

- **Un único service agnóstico del feature: `connectors/connectors.service.ts`.** Consolida **todas** las
  operaciones agnósticas al kind — commands (`syncConnectorSubjects`, `disconnectConnector`) **y** reads
  (`listSubjectCandidates`, `listConnections`) — como funciones exportadas de ese módulo. **No** hay
  `sync.service.ts`/`disconnect.service.ts` separados (se fusionan aquí) ni un "read service" aparte.
  - **Por qué un solo módulo agnóstico:** al ser la **superficie compartida del feature** e independiente del
    kind, los services **connector-específicos** (p.ej. `notion/connect.service.ts`) pueden **llamarlo** cuando
    lo necesitan — es su punto de reutilización común, sin duplicar orquestación por connector.
  - **Lo connector-específico vive aparte** (p.ej. `notion/connect.service.ts` para el `exchangeCode` +
    create-or-reconnect de Notion): usa `exchangeCode`, es Notion-only, no agnóstico → no va en
    `connectors.service.ts`. Puede apoyarse en `connectors.service.ts` para lo agnóstico.
- **Función async, no clase.** No hay estado/lifecycle; una clase sería ceremonia. Coherente con el estilo del
  repo (`discoverSubjects`, `findOwnedUserConnector`, `signState` son funciones).
- **Hono-free (regla dura):** no importa `hono` ni tipos HTTP (`Context`, `HTTPException`, …). Es lo que lo hace
  reutilizable por un worker async futuro (arch §5.7) — el worker más probable es otro entrypoint Bun dentro de
  `apps/api` (`src/worker.ts`) que importa el mismo `*.service.ts`. No se crea un package `@ally/connectors`
  todavía (YAGNI); si el worker llega a ser un deployable separado, mover un service Hono-free a un package es
  mecánico.
- **Accede a la persistencia directo vía `@ally/db`.** Importa `schema` (`@ally/db`) y operadores de
  `drizzle-orm`, y ejecuta queries/transacciones ahí. La DB *es* la capa de persistencia; no hay repository.
- **Dueño de la transacción.** Recibe `db` por `deps` y **abre él** `db.transaction(...)` cuando el invariante
  de negocio lo exige (qué hacer fuera del happy path es una decisión de negocio). El router nunca abre ni pasa
  una tx. Cuando una operación necesita un `SecretStore` ligado a la tx, el service construye uno tx-scoped
  (`createDevSecretStore({ db: tx })`), como ya hacen `disconnect`/`connect`.
- **DI explícita por objeto `deps`.** El módulo de composición **`connectors/deps.ts`** exporta `connectorDeps`
  (cierra sobre `db`, `createDevSecretStore({ db })`, `resolveConnector`). El router importa `connectorDeps` (no
  `db`) y lo pasa; el worker arma el suyo; los tests inyectan fakes → testeo sin HTTP. Esto es lo que sostiene
  el invariante "el router nunca importa `@ally/db`" (§2) sin perder la DI.
  > Nota de coherencia: `ownership.ts` hoy usa el `db` singleton de `@ally/db` a nivel módulo (no vía `deps`).
  > Es Hono-free y funciona; se acepta como un seam menor conocido. Si el worker necesitara un `db` distinto,
  > se le pasa `db` por parámetro entonces — no ahora.
- **Devuelve un objeto de dominio plano** (p.ej. `{ topLevelSeen, subjectsUpserted, subjectsDeleted, warnings }`),
  **no** el shape de wire. El `.parse` del contrato de salida es del router (el worker quiere el dominio, no el wire).

---

## 4. Reads: también `router → service → db`, en el mismo `connectors.service.ts`

Los reads **no** son un caso especial ni un módulo aparte. Van por el **mismo** `connectors/connectors.service.ts`
que los commands, como funciones exportadas más (`listSubjectCandidates`, `listConnections`), Hono-free y con el
Drizzle adentro. **No** hay "read service", **no** hay `*.queries.ts`, **no** hay acceso directo del router a `db`.

- Cada read encapsula `query + map + filtro de tenant (user_id)` y, cuando corresponde, la ownership vía
  `findOwnedUserConnector` (→ `NotFound` si `null`). Devuelve objetos de dominio; el router hace el `.parse` de
  salida.
- Diferencia con un command: un read **no** abre transacción ni necesita la maquinaria de un `db.transaction`.
  Es simplemente otra función del service agnóstico — no una figura de capa distinta.

Esto cierra el invariante "el router no toca persistencia" **también** para las lecturas, sin reintroducir la
ambigüedad store/repository ni las query-functions-desde-el-router de la revisión anterior.

---

## 5. `zValidator` — dónde aplica

- **Estándar** para input real (body/query): `zValidator("json"|"query", …)` + `c.req.valid(...)`.
- **En el slice actual del connector casi no aparece:** los path params de tenant quedan **excluidos** (§2, por
  la no-enumeración), y el callback de Notion tiene **query params condicionales** (`error` corta antes de
  validar `state`/`code`; el orden de los cortes 4xx es semántico) — por eso el callback lee con `c.req.query()`
  hoy, no con un `zValidator` de todo el objeto.
- **Aplica plenamente en el próximo slice** (endpoints con body real, p.ej. seleccionar/materializar
  candidatos): ahí cada handler con input de verdad valida con `zValidator` en el boundary.

---

## 6. Manejo de errores — dominio tipado + `app.onError` central

El service **lanza** errores de dominio tipados; el router **no** ramifica por status; un único `app.onError`
mapea dominio → HTTP. (Se eligió *throw* sobre *Result types*: compone con la centralización que manda
`hono-bun`, evita hilar `Result` en cada llamada, y not-found/forbidden son **excepcionales**, no control-flow
esperado.)

- **Taxonomía** (`apps/api/src/lib/errors.ts`, Hono-free, importable por services y el worker futuro):
  `DomainError` base con `code` discriminante — `NotFound`, `Forbidden`, `Conflict`, `DomainValidation`. Sin HTTP
  adentro.
- **Mapeo en `app.onError`** (`apps/api/src/app.ts`, `handleAppError` — única tabla):

  | Lanza el service | `app.onError` responde |
  |---|---|
  | `DomainError{code:"NotFound"}` | `404 { error: "Not found" }` (shape de tenancy) |
  | `DomainError{code:"Forbidden"}` | `403` |
  | `DomainError{code:"Conflict"}` | `409` |
  | `DomainError{code:"DomainValidation"}` | `400` |
  | `HTTPException` (p.ej. 401 de `requireAuth`) | `err.getResponse()` (passthrough) |
  | cualquier otro `Error` | `500` genérico (log server-side, **sin** filtrar internals) |

  `app.notFound` (`handleNotFound`) devuelve el mismo `{ error: "Not found" }` 404 para rutas no matcheadas.
- **Tenancy 404 vive en el service.** El service llama `findOwnedUserConnector` (Hono-free, devuelve `null`) y
  **lanza `NotFound`** si no hay row. Motivo: el service es la unidad reutilizable; un worker que opera sobre un
  `userConnectorId` **también** necesita la aislación de tenant. Se preserva "no filtrar existencia": inexistente
  / ajeno / UUID malformado → todos `null` → `NotFound` → 404 idéntico.
- **Validación de INPUT ≠ error de dominio.** Los 4xx de forma de request (`Missing state`, `Invalid state`,
  `Missing code`, el 200 `cancelled` del callback) son **boundary HTTP** y se quedan en el router. No pasan por
  `DomainError`.

---

## 7. Enforcement (lint) — hace mecánico el invariante

ESLint `no-restricted-imports`:
- **(a)** prohibir `@ally/db` y `drizzle-orm` en `**/routes.ts` — garantía "el router no toca persistencia".
- **(b)** prohibir `hono*` en `**/*.service.ts` — garantía "worker-reutilizable".

Los services **sí** pueden importar `@ally/db`/`drizzle-orm` (es su capa de persistencia). Verificación por
`grep` de que ningún `routes.ts` importa `@ally/db`/`drizzle-orm`. (No existe `*.queries.ts` en el enforcement:
esa figura se eliminó, §0.)

---

## 8. Breakdown del refactor (para `backend-engineer`)

> Reglas CLAUDE.md: **test-first (`bun test`)**, diffs chicos, pocos archivos, un cambio coherente por tarea.
> **Invariante duro: los tests existentes quedan en verde en cada paso** — es un refactor de estructura, el
> comportamiento observable no cambia.

**Estado actual:**

| Tarea | Qué | Estado |
|---|---|---|
| **R1** | `lib/errors.ts` (`DomainError` + subclases) + `app.onError`/`app.notFound` | ✅ **hecho** |
| **R2** | `deps.ts` (`connectorDeps`) + `syncConnectorSubjects` (`sync.service.ts`), handler `POST /:id/sync` thin | ✅ **hecho** |
| **R3** | `disconnectConnector` (`disconnect.service.ts`), handler `DELETE /:id` thin | ✅ **hecho** |
| **R4** | `connectNotion` (`notion/connect.service.ts`), handler `callback` thin (state/CSRF en el router) | ✅ **hecho** |
| **R5** | **Consolidar operaciones agnósticas (sync + disconnect + reads) en `connectors.service.ts`; router sin `@ally/db`** | ⏳ **pendiente** |
| **R6** | **Enforcement (lint)** | ⏳ **pendiente** |

### R5 — Consolidar operaciones agnósticas en `connectors.service.ts` + router sin `@ally/db`  ⏳ pendiente
- **Goal:** crear **`apps/api/src/connectors/connectors.service.ts`** como el único service agnóstico del feature
  (§3) y dejar a los reads yendo `router → service → db`:
  - **Fusionar** los commands ya extraídos: mover `syncConnectorSubjects` (de `sync.service.ts`) y
    `disconnectConnector` (de `disconnect.service.ts`) a `connectors.service.ts`; **eliminar** esos dos archivos.
  - **Agregar las dos lecturas** hoy inline en `apps/api/src/connectors/routes.ts`, Hono-free, con el Drizzle
    adentro y el filtro de tenant incluido:
    - `listSubjectCandidates({ userConnectorId, userId }, deps) → DomainCandidate[]` — incluye la ownership vía
      `findOwnedUserConnector({ requireActive: false })` (→ `NotFound` si `null`).
    - `listConnections({ userId }, deps) → DomainSummary[]`.
  **No** son query-functions (`*.queries.ts`), **no** un repository, **no** un "read service" aparte — son
  funciones más del mismo service agnóstico (los reads sin transacción). `notion/connect.service.ts` queda
  connector-específico y puede apoyarse en `connectors.service.ts` si lo necesita.
- **AC:** los handlers `GET /:userConnectorId/subjects/candidates` y `GET /` **dejan de importar `@ally/db` y
  `drizzle-orm`**: llaman a las funciones de `connectors.service.ts` con `connectorDeps` y hacen
  `SubjectCandidatesResponse.parse` / `ConnectorSummary.parse`. El param de tenant **sin** uuid-`zValidator` que
  400ee (§2). Los handlers `POST /:id/sync` y `DELETE /:id` siguen thin apuntando al import consolidado. Tests de
  ruta y de unidad (sync/disconnect ya existentes) siguen verdes; nuevos tests de unidad de los reads (tenant
  filtra correcto; `candidates` de conexión ajena → `NotFound`; conexión desconectada aún lista candidatos previos
  por `requireActive: false`).
- **Dep:** R2–R4 (reusa `connectorDeps` y los commands ya extraídos). **Nota:** con R5 hecho, `routes.ts` deja de
  importar `@ally/db`/`drizzle-orm` y todo lo agnóstico vive en un solo `connectors.service.ts`.

### R6 — Enforcement (lint) + doc  ⏳ pendiente
- **Goal:** ESLint `no-restricted-imports` — (a) `@ally/db`/`drizzle-orm` prohibidos en `**/routes.ts`;
  (b) `hono*` prohibido en `**/*.service.ts`. Nota en `apps/api/README` apuntando a esta ADR.
- **AC:** el lint falla si un service importa Hono o si un route importa `@ally/db`/`drizzle-orm`. Tests en verde.
- **Dep:** R5 (para que `routes.ts` ya esté limpio antes de prender la regla). No mueve lógica; solidifica el
  invariante.

---

**Resumen ejecutable (fuente de verdad final):** tres capas por feature — **controller (router) → service → db**.
El **router** (`*/routes.ts`) es solo el borde HTTP (auth, `zValidator`, state/CSRF, params, `.parse` de salida y
mapeo de errores) y **nunca importa `@ally/db`/`drizzle-orm`**. El **service** (`*.service.ts`) es Hono-free,
dueño de su transacción, y **accede a `@ally/db` (Drizzle) directamente** — la DB *es* la capa de persistencia.
**Reads y writes van por el mismo camino** (`router → service → db`), consolidados en **un único
`connectors.service.ts` agnóstico** (sync + disconnect + reads); **no** hay "read service", repository/store ni
query-functions-desde-el-router. Errores de **dominio tipados** + **`app.onError`** central (tenancy 404 baja al
service). **R1–R4 hechos**; quedan **R5** (consolidar lo agnóstico en `connectors.service.ts` + router sin
`@ally/db`) y **R6** (lint).
