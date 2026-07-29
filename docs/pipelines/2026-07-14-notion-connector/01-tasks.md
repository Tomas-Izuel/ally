# ally — Connector de Notion (Release 1.0): desglose de tareas atómicas

> Documento hermano de [`00-architecture.md`](./00-architecture.md). Consumido por `backend-engineer`.
> **Rev 2** — reescrito tras el challenge del usuario (arch §2): **se elimina el strategy engine y
> `hierarchy_node`**; el "mapeo" se reduce a **descubrir materias top-level**. Cambios marcados **[Rev 2]**.
> Reglas (CLAUDE.md): **un cambio coherente por tarea**, **pocos archivos**, **diff revisable a ojo**,
> **test-first (`bun test`)**, explicar qué y por qué. Migraciones: **`generate → review .sql → commit →
> migrate`; `push` PROHIBIDO**.
> **Lane única: `backend` / `shared`.** Nada de `apps/web`. **Sin trabajo de AI/ML** → **no requiere
> `ai-advisor`**.
> **Bloqueante de diseño:** las tareas asumen aprobadas las **enmiendas E1–E4** al data-model (arch §6 /
> pregunta abierta 1). Si el usuario las rechaza, este breakdown se revisa antes de arrancar.

**Orden estrictamente secuencial — una tarea por vez.** Cada tarea arranca cuando la anterior está
implementada, testeada y **revisada por el usuario**. Sin paralelismo (disciplina del repo).

```
T1 → T2 → T3 → T4 → T5 → T6 → T7 → T8 → T9
```

**Prerrequisito externo (no es tarea de código; bloquea solo la E2E real):** registrar la **integración
public de Notion del connector** (dedicada, separada del login — arch §5.1) y obtener
`NOTION_CONNECTOR_CLIENT_ID` / `NOTION_CONNECTOR_CLIENT_SECRET`, redirect
`http://localhost:3000/api/connectors/notion/callback`. No bloquea scaffolding ni tests (Notion se mockea).
Depende de preguntas abiertas 2, 4, 5 del arch doc.

---

### T1 — [shared] Contratos Zod base del connector (`@ally/contracts`)
- **Lane:** shared.
- **Goal:** fuente única de enums y shapes del connector (espejo Zod de los enums SQL de T2).
- **Acceptance criteria:**
  - `src/connector.ts`: `ConnectorKind` (`"notion"|"gdrive"`), `NodeType` (`page|database|folder|file`) como
    enums Zod. **[Rev 2] SIN `NodeRole`** (retirado por E3).
  - `SubjectCandidate` (`{ id, externalId, title: string|null, nodeType, possiblyNested?: boolean }`),
    `SubjectCandidatesResponse`, `SyncResult` (`{ topLevelSeen, subjectsUpserted, subjectsDeleted, warnings }`),
    `ConnectorSummary` (`{ id, kind, workspaceName, lastSyncedAt, disconnectedAt }`).
  - Barrel `src/index.ts` re-exporta. Test-first: enums aceptan/rechazan valores; tipos inferidos exportados.
- **Interfaces/contratos:** contrato de los endpoints de T8/T9; réplica 1:1 de los enums SQL de T2.
- **Dependencias:** ninguna.
- **Out of scope:** `NodeRole`, contratos de `unit`/`source`/`syllabus`/billing, input schemas OAuth (Notion).

---

### T2 — [shared] Migración: enums + tabla `connector` + seed `notion`
- **Lane:** shared (`@ally/db`).
- **Goal:** primera migración de **dominio** del repo (la 0000 es de auth).
- **Acceptance criteria:**
  - Drizzle: enums `connector_kind`, `node_type`. **[Rev 2] NO crear `node_role`** (E3). Tabla `connector`
    (`id uuid default gen_random_uuid()`, `kind connector_kind`, `name text`, timestamps).
  - `export * from './connector'` en `packages/db/src/schema/index.ts`. Extensión `pgcrypto` presente.
  - `db:generate` → `.sql` reviewable → commit (schema TS + `.sql`) → `db:migrate` aplica.
  - **Seed** idempotente fila `connector` `kind='notion'` (`ON CONFLICT DO NOTHING`), documentado en README.
- **Interfaces/contratos:** enums SQL = fuente; 1:1 con Zod de T1.
- **Dependencias:** T1.
- **Out of scope:** cualquier otra tabla.

---

### T3 — [shared] Migración: tabla `user_connector`
- **Lane:** shared (`@ally/db`).
- **Goal:** config/credencial-pointer por usuario+connector (data-model §2).
- **Acceptance criteria:**
  - Tabla `user_connector`: `id uuid`, **`user_id text` FK→`user(id)` ON DELETE CASCADE**, `connector_id uuid`
    FK, `credentials_ref text NOT NULL`, `strategy_name text NULL`, `strategy_version integer NULL`
    (columnas presentes por compat. con el data-model; **no se usan roles** en el slice), `sync_cursor text NULL`,
    `last_synced_at`, `disconnected_at`, `workspace_id text NULL`, `workspace_name text NULL`, timestamps.
  - Index `(user_id)`; `UNIQUE(user_id, connector_id, workspace_id) WHERE disconnected_at IS NULL`.
  - `db:generate` → review (**`user_id` es `text`**; FK cascade) → commit → `db:migrate`.
- **Interfaces/contratos:** `credentials_ref` = puntero opaco al `SecretStore` (T6), NUNCA el token.
- **Dependencias:** T2.
- **Out of scope:** lógica OAuth/secret (solo schema).

---

### T4 — [shared] **[Rev 2]** Migración: tabla `subject` (slim) + `connector_secret`
- **Lane:** shared (`@ally/db`).
- **Goal:** **[Rev 2]** reemplaza la vieja migración de `hierarchy_node` (retirada por E3). `subject` es el
  hogar de las materias candidatas; `connector_secret` respalda el `SecretStore`.
- **Acceptance criteria:**
  - `subject` (reformado por E1/E3): `id uuid`, **`user_id text` FK** (tenant), `user_connector_id uuid` FK,
    `external_id text NOT NULL`, `external_parent_id text NULL`, `node_type node_type`, `name text`,
    `imported boolean NOT NULL default false`, `processing_status` (usar `text` con check o crear el enum
    `processing_status` **solo si** es barato; recomendado `text` + check en este slice para no arrastrar el
    enum completo), `last_synced_at`, `deleted_at`, timestamps.
    Constraints: **`UNIQUE(user_connector_id, external_id)`**, index `(user_connector_id) WHERE deleted_at IS NULL`.
    **[Rev 2] SIN `hierarchy_node_id`** (E3).
  - `connector_secret`: `id uuid`, `user_connector_id uuid` FK, `ciphertext text`, `iv text`, `auth_tag text`,
    `key_id text`, `scheme_version integer`, timestamps.
  - `db:generate` → review → commit → `db:migrate`.
- **Interfaces/contratos:** `UNIQUE(user_connector_id, external_id)` habilita el **upsert idempotente** del
  descubrimiento (T8). `connector_secret` es el backend de la impl dev de `SecretStore` (T6).
- **Dependencias:** T3.
- **Out of scope:** `hierarchy_node` (retirada), `unit`/`source`/`syllabus` (fuera del slice).

---

### T5 — [backend] `packages/connector-core`: interfaces (tipos, sin implementación)
- **Lane:** backend/shared.
- **Goal:** package nuevo con la **costura mínima** (arch §5.3). **[Rev 2] SIN `HierarchyStrategy`**.
- **Acceptance criteria:**
  - `package.json` + `tsconfig.json`. `src/types.ts`: `ConnectorCredentials`, `SubjectCandidate`, y las
    interfaces `Connector` (con `listTopLevel`, **no** `listNodes`) y `SecretStore`. Barrel `src/index.ts`.
  - Test-first type-level (compilación) que fija los shapes; sin lógica.
- **Interfaces/contratos:** no conoce Hono ni Notion; solo la abstracción. La impl Notion llega en T7/T8.
- **Dependencias:** T1 (reusa `ConnectorKind`/`NodeType`).
- **Out of scope:** implementación concreta; **no** métodos "por si acaso" (una sola impl real).

---

### T6 — [backend] `SecretStore`: impl dev (AES-256-GCM) + esquema `credentials_ref`
- **Lane:** backend.
- **Goal:** cifrar/descifrar `ConnectorCredentials` at-rest con clave de env → `connector_secret`
  (arch §5.2, D-B). Costura KMS prod documentada, no implementada.
- **Acceptance criteria:**
  - Env fail-fast (Zod): `CONNECTOR_SECRET_KEY` (32 bytes). `.env.example` documentado.
  - `put/get/delete` sobre `connector_secret` con `crypto` nativo (AES-256-GCM, iv aleatorio, auth tag).
    `credentials_ref` = puntero opaco (p.ej. `secret://connector/{uuid}`).
  - Test-first (`bun test` vs Postgres local): roundtrip `put→get` idéntico; el ciphertext en DB **no**
    contiene el token en claro; `delete` borra; `get` de ref inexistente falla claro.
  - README: costura prod (KMS envelope) + permisos IAM del `noeticai-ec2-role` (`kms:GenerateDataKey`/`Decrypt`).
- **Interfaces/contratos:** implementa `SecretStore` de T5. Token nunca se loguea.
- **Dependencias:** T4 (tabla), T5 (interfaz).
- **Out of scope:** impl KMS real (fase prod/infra).

---

### T7 — [backend] Notion OAuth: authorize URL + `exchangeCode` + endpoints connect/callback
- **Lane:** backend (`apps/api` + impl Notion).
- **Goal:** flow OAuth **dedicado del connector** (separado del login, arch §5.1/D-A) que crea `user_connector`
  y guarda credenciales vía `SecretStore`.
- **Acceptance criteria:**
  - Env fail-fast (Zod): `NOTION_CONNECTOR_CLIENT_ID`, `NOTION_CONNECTOR_CLIENT_SECRET`,
    `NOTION_CONNECTOR_REDIRECT_URI`.
  - Impl parcial de `Connector` (Notion): `buildAuthorizationUrl({ state, redirectUri })` y
    `exchangeCode({ code, redirectUri })` → `POST https://api.notion.com/v1/oauth/token` con **Basic auth** +
    header `Notion-Version`; parsea `access_token`, `refresh_token?`, `workspace_id`, `workspace_name`, `bot_id`.
  - Endpoints bajo `requireAuth`: `GET /api/connectors/notion/connect` (`state` firmado ligado a `userId`, 302)
    y `GET /api/connectors/notion/callback` (valida `state`; maneja `error=access_denied` sin crear filas;
    `exchangeCode`; `SecretStore.put`; **upsert** `user_connector` con `credentials_ref`, `workspace_id/name`).
  - Test-first (`app.request`, Notion **mockeado**): callback con `code` válido crea `user_connector` +
    `connector_secret` y **no** filtra el token en body/logs; `state` inválido → 400; `access_denied` → sin filas.
- **Interfaces/contratos:** base `/api/connectors/notion/*`. Respeta D3: **no** usa `auth.api.getAccessToken`
  ni la tabla `account`.
- **Dependencias:** T6.
- **Out of scope:** descubrimiento de materias (T8). `refresh` puede stubearse acá.

---

### T8 — [backend] **[Rev 2]** Descubrimiento de materias: `listTopLevel` + upsert `subject`
- **Lane:** backend.
- **Goal:** **[Rev 2]** reemplaza el viejo `listNodes` + `map_hierarchy` + strategy. Descubre las materias
  top-level y las persiste como `subject` candidatos (arch §3.2/§5.4). **Sincrónico** (D-C).
- **Acceptance criteria:**
  - `listTopLevel(creds)` recorre `POST /v1/search` (filtro `object ∈ {page,database}`) paginado
    (`start_cursor`/`has_more`/`next_cursor`, `page_size=100`), **filtra top-level** (`parent.type=="workspace"`),
    y para **database** top-level expande sus filas como materias (regla sub-1). Normaliza a `SubjectCandidate`.
  - **Throttle ~3 rps** + manejo de **429 con `Retry-After`** (backoff acotado). `refresh` completado para
    `grant_type=refresh_token` ante 401 (si hay `refresh_token`).
  - `discoverSubjects` (función **pura**) + persistencia: **upsert idempotente** por
    `UNIQUE(user_connector_id, external_id)`; **soft-delete** (`deleted_at`) de materias ausentes (P10);
    marca `possiblyNested` cuando hay 1 top-level con N hijos-página (warning, no bloquea). Escribe
    `user_connector.last_synced_at`, `sync_cursor`.
  - Endpoint `POST /api/connectors/:userConnectorId/sync` (bajo `requireAuth`, valida ownership por `user_id`):
    lee credenciales (`SecretStore`) → `listTopLevel` → `discoverSubjects` → devuelve `SyncResult`.
  - Test-first (Notion mockeado): Search de 2+ páginas → materias correctas; database top-level → filas como
    materias; **re-`sync` NO duplica** (idempotente); materia ausente → `deleted_at`; ownership ajeno → 403/404;
    429 con `Retry-After` se reintenta.
- **Interfaces/contratos:** `SyncResult` = contrato de T1. `discoverSubjects` **pura** (reutilizable por un
  worker en el futuro slice de jobs). **[Rev 2] Sin strategy engine, sin árbol, sin roles.**
- **Dependencias:** T7.
- **Out of scope:** enumerar contenido interno/sources (slice de embeddings), jobs/Redis (D-C), IA.

---

### T9 — [backend] Endpoints de lectura: candidatos + resumen + desconexión
- **Lane:** backend (`apps/api`).
- **Goal:** cerrar el slice — **mostrar materias candidatas** y exponer estado/desconexión.
- **Acceptance criteria:**
  - `GET /api/connectors/:userConnectorId/subjects/candidates` → `SubjectCandidatesResponse`
    (`subject` con `imported=false`, `deleted_at IS NULL`, filtrado por `user_id`).
  - `GET /api/connectors` → `ConnectorSummary[]` del usuario (activos y desconectados).
  - `DELETE /api/connectors/:userConnectorId` → soft-disconnect (`disconnected_at`); revoke best-effort del
    token en Notion (si se confirma pregunta abierta 6); sin borrado físico.
  - Test-first: candidatos coinciden con lo descubierto en T8; tenancy respetada (ajeno → 404); `DELETE` marca
    `disconnected_at` y deja de listarse como activa.
- **Interfaces/contratos:** contratos de T1; `requireAuth` = origen del `userId`. **Punto de corte del slice.**
- **Dependencias:** T8.
- **Out of scope:** selección/materialización de contenido (próximo slice), UI (`apps/web`).

---

## Resumen de orden de ejecución (estrictamente secuencial)

1. **T1** — contratos Zod (enums + shapes, **sin `NodeRole`**).
2. **T2** — migración enums + `connector` + seed `notion`. *(primera migración de dominio)*
3. **T3** — migración `user_connector` (`user_id text`).
4. **T4** — **[Rev 2]** migración `subject` (slim, sin `hierarchy_node_id`) + `connector_secret`.
5. **T5** — `connector-core`: interfaces (**sin `HierarchyStrategy`**).
6. **T6** — `SecretStore` dev (AES-GCM) + `credentials_ref`.
7. **T7** — Notion OAuth (authorize + exchange) + connect/callback → crea `user_connector`.
8. **T8** — **[Rev 2]** descubrimiento de materias (`listTopLevel` + upsert `subject`), sincrónico.
9. **T9** — candidatos + resumen + desconexión. **← corte del slice.**

Cada tarea: diff chico, pocos archivos, test-first, revisable a ojo. Notion se mockea en todos los tests; el
flow OAuth real se valida E2E manual tras registrar la integración del connector (prerrequisito externo).
**Sin IA en todo el slice → sin `ai-advisor`.** **[Rev 2]** vs Rev 1 desaparecieron: la tarea de strategy
engine, la migración de `hierarchy_node`, la interfaz `HierarchyStrategy` y el enum `node_role` — el slice
quedó de 10 a 9 tareas y más chico. El próximo slice arranca en "seleccionar candidatos → enumerar contenido
(sources planas bajo subject) → embeddings" (AI-gated), sujeto a la aprobación de las enmiendas E1–E4.
