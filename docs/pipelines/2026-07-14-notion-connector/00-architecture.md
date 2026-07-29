# ally — Connector de Notion (Release 1.0): arquitectura del primer slice

> Estado: **propuesta, pendiente de aprobación** antes de implementar.
> Autor: software-architect. **No contiene código de aplicación** (solo shapes de interfaz en prosa/pseudocódigo).
> Fecha: 2026-07-14. **Rev 2** — incorpora el challenge del usuario a la jerarquía (§2), que **cambió el diseño**.
> Documento hermano: [`01-tasks.md`](./01-tasks.md) (breakdown atómico para `backend-engineer`).
> Fuentes de verdad: [`docs/architecture/00-planning.md`](../../architecture/00-planning.md),
> [`docs/architecture/01-data-model.md`](../../architecture/01-data-model.md) (con la **enmienda propuesta
> 2026-07-14** que este doc justifica), [`docs/pipelines/2026-07-13-auth-api/`](../2026-07-13-auth-api/).

---

## 1. Problema, contexto y entorno

Auth MVP (better-auth: login social Google + Notion, `requireAuth`, `GET /me`, sesión en Hono) mergeado.
Decisión del usuario: construir el **connector de Notion (Release 1.0)**; Google Drive queda para **Release
2.0** (solo se considera para no cerrar puertas de diseño). Objetivo del slice: primer corte vertical
end-to-end del pipeline de ingesta: **conectar Notion → descubrir materias → mostrar las materias candidatas**.

### Restricciones
- **CLAUDE.md (control máximo en `apps/api`):** diffs chicos, pocos archivos, test-first (`bun test`), una
  tarea coherente por vez.
- **Greenfield:** solo existe la migración `0000` (better-auth). No hay schema de dominio migrado;
  `packages/connector-core` no existe; `packages/contracts` solo tiene auth.
- **`user.id` es `text`** → toda FK de tenant es `text` (enmienda 2026-07-13 del data-model).

### Entorno AWS verificado vía AWS MCP (read-only, no asumido)
| Dimensión | Hallazgo real (2026-07-14) | Consecuencia |
|---|---|---|
| Identidad | Cuenta `445363793757`, `us-east-1`, `user/noeticai-bootstrap` | Entorno de arranque. |
| Cómputo | **Sin ECS**. Existe `noeticai-ec2-role` | Deploy target = **EC2 + Docker**. El connector corre dentro de `apps/api`. |
| Datos | **Sin RDS** (0 clusters/instances). Existe `AWSServiceRoleForRDS` | **No hay Postgres de prod aún**; todo corre en el docker-compose local (auth T1). |
| Storage | 1 bucket `noeticai-docs-prod` | Reutilizable a futuro para syllabus/sources. **No se usa acá.** |
| Deploy | Rol OIDC `noeticai-github-deploy` | Confirma Docker(arm64)→GHCR→AWS(OIDC). |

> El slice se diseña para **correr 100% local hoy** y dejar la costura de prod lista, sin exigir infra AWS
> inexistente. No se llamó a Cost Explorer (cuenta casi vacía → gasto marginal).

---

## 2. El challenge del usuario a la jerarquía — evaluación rigurosa y veredicto

El usuario cuestionó la pieza central del data-model aprobado: `hierarchy_node` como **árbol** + un **strategy
engine** que asigna roles `subject/unit/author/material`. Su tesis:
1. Imponer que el **top del workspace = materia** (en database o pages) → elimina la ambigüedad.
2. Debajo de la materia, **no mapear roles**: recorrer todo el contenido, chunkear/embedear y matchear a nivel
   **átomo**. El árbol intermedio (author/unit/topic) es irrelevante porque la comparación es atómica.
3. Persistir por átomo/evidencia la **ruta de origen** (page/block concreto) solo para localizarlo en
   re-sync/writeback — como puntero, no como árbol de roles.

### 2.1 Veredicto: **CORRECTO (mayormente), y expone un defecto real del modelo aprobado.**
No lo defiendo por inercia: la propuesta es acertada y **simplifica de verdad**. Una sola precisión conceptual
(§2.2). El resto se adopta.

### 2.2 La precisión que hay que fijar (para no romper D2)
El usuario dice "todo lo de abajo, ¿no podría ser una tarea recursiva para **obtener átomos**?". Ojo: en el
modelo aprobado (D2) **los atoms vienen del SYLLABUS, no de las notas**. Las notas del alumno son la
**evidencia** que **cubre** los atoms. Entonces "recorrer recursivamente" produce **sources/chunks**, no
atoms; el matching atómico compara esos chunks contra los atoms del syllabus. Con esa traducción, el punto
**estructural** del usuario (aplanar el lado-notas; la ubicación como puntero) es **exactamente correcto** y
no toca la relación `atom→unit` (que viene del syllabus).

### 2.3 El defecto real que el challenge destapa (la tensión que señaló el coordinador)
Sí, la tensión existe y es un **bug de diseño**, no una ambigüedad benigna. En el data-model:
`unit` está clasificado **[ESPEJO]** con `hierarchy_node_id NOT NULL` y `external_id` (viene del árbol de
notas), **pero** el planning §6 dice que `infer_syllabus` **crea units** (vienen del syllabus). **Dos fuentes
de `unit` que no pueden coexistir.** Y arrastra a `source.unit_id NOT NULL` + `source.hierarchy_node_id NOT
NULL`: el modelo intentó hacer que el **árbol de notas** espejara la **estructura del programa**
(subject→unit→source), cuando son **ortogonales**:
- **Programa** = `subject → unit → atom`, **derivado del SYLLABUS**.
- **Notas del alumno** = **evidencia plana** bajo la materia: `source`s que se chunkean y matchean contra
  atoms. Su ubicación en el árbol (author/topic) es **metadata**, no estructura.

Respondiendo a la pregunta directa del coordinador: **sí, es así, no te equivocás.** Los `unit` del programa
vienen del **syllabus**; la jerarquía de las notas es **material de evidencia**, no estructura del programa.
Por lo tanto aplanar el lado-notas es correcto **sin tocar `atom→unit`** (que sigue viniendo del syllabus).

### 2.4 ¿Qué se rompe / qué se simplifica, con precisión?
- **El strategy engine (P3) se vuelve innecesario.** Se justificaba por layouts variables
  `subject→unit→author→notas`. Con **subject-at-top impuesto** + **units-desde-syllabus**, ya no hay que
  *interpretar* el layout de notas: `subject` = objeto top-level compartido (regla trivial y determinística),
  y todo lo de abajo es evidencia sin rol. **P3 se retira.**
- **`hierarchy_node` como árbol de roles se elimina.** Sus funciones residuales (espejo para
  re-sync/soft-delete/writeback) las cubre un **espejo plano de `source`** (external_id + content_hash +
  external_parent_id + deleted_at). El self-FK `parent_node_id` y el enum `node_role` no aportan: el árbol
  intermedio se reconstruye **en memoria** al sincronizar (para navegar la API de Notion) pero **no se
  persiste** como estructura con roles.
- **Writeback in-place (D1) y anti-loop (`written_content_hash`):** cubiertos **sin** árbol de roles. El
  target es la page/block concreta = `source.external_id` (→ `writeback_operation.external_target_id`);
  `atom_source → source → external_id` da la ruta. Confirmado: **`atom_source` + `source` + `external_id`
  alcanzan** (punto 3 del usuario).
- **Re-sync (D2/D5) y soft-delete (P10):** un espejo **plano** de sources bajo el subject (external_id +
  content_hash) alcanza: página que desaparece → `deleted_at`; `content_hash` que cambia → re-chunk/re-match.
  **No hace falta la capa de roles.**

### 2.5 ¿La restricción "subject-at-top" es aceptable y robusta?
Sí, y es **más robusta** que un strategy engine adivinando. Punto de anclaje: **el page-picker de OAuth de
Notion**. Los objetos que el alumno **elige compartir** en el consentimiento **son** sus materias
(top-level). Degradación con gracia:
- **Una sola página con todo** → 1 materia; todo su contenido = evidencia. Correcto.
- **Database top-level** → cada fila (page) es una materia. Regla determinística sub-1.
- **Materias anidadas bajo un "Facultad"** → si comparte solo "Facultad", obtiene 1 materia "Facultad".
  Detectamos el caso (1 top-level con muchos hijos-página) y **avisamos**: "compartiste 1 página; ¿querías
  compartir cada materia por separado?". No rompe: degrada + guía. La UI/onboarding comunica la regla.

### 2.6 Conclusión de diseño (adoptada)
Se adopta la propuesta con la precisión de §2.2. **Se retiran** el strategy engine, `hierarchy_node`-árbol y
el enum `node_role`. Se proponen las **enmiendas E1–E4** al data-model maestro (§6), ya anotadas como
*pendientes* en `docs/architecture/01-data-model.md`. El slice **se simplifica y se acorta** (§4).

---

## 3. Research: integración con Notion (Context7, API oficial, `Notion-Version 2026-03-11`)

### 3.1 Auth: OAuth público
- Integración **public**: `authorization_url` (el alumno elige qué compartir en el page-picker) → callback con
  `code` → **`POST https://api.notion.com/v1/oauth/token`** con **HTTP Basic** (`base64(client_id:client_secret)`),
  body `{ grant_type:"authorization_code", code, redirect_uri }`.
- Respuesta: `access_token` (bearer), `workspace_id`, `workspace_name`, `bot_id`, `owner`,
  `duplicated_template_id`, y **`refresh_token` (nullable)**.
- **Rotación:** la API nueva **puede** emitir `refresh_token` (`grant_type:"refresh_token"`) según config.
  Diseño: persistir `access_token` **y** `refresh_token` si viene; refrescar on-demand ante 401. No asumir
  token eterno.
- Token **workspace-scoped**; un alumno con varios workspaces → **varias filas `user_connector`**.

### 3.2 Descubrimiento de materias (top-level)
- **Search** (`POST /v1/search`, filtro `object ∈ {page,database}`) devuelve objetos accesibles con su campo
  **`parent`** (`workspace` / `page_id` / `database_id`). Paginado `start_cursor`/`has_more`/`next_cursor`,
  `page_size` máx **100**. Los **top-level** = objetos cuyo `parent.type == "workspace"` (o data source raíz)
  → **candidatos a materia**. Alcanza **sin** bajar bloques.
- **Retrieve block children** (`GET /v1/blocks/{id}/children`) y el recorrido recursivo del contenido = **fase
  posterior** (embeddings), fuera de este slice.

### 3.3 Rate limits e incremental
- **~3 req/s** promedio con bursts; exceso → **429 + `Retry-After`**. El cliente **debe** throttlear y respetar
  `Retry-After` (restricción de T7/T8).
- **No hay delta token real**: el re-sync incremental futuro usa `last_edited_time` como `sync_cursor`
  (o connection webhooks). En este slice `sync_cursor` se **escribe** como marca de agua; el re-sync completo
  es fase posterior.

---

## 4. Alcance del slice (variante adoptada tras §2)

**Cortar en "mostrar materias candidatas".** Flujo: connect (OAuth) → descubrir top-level = materias →
persistir como `subject` candidatos (upsert idempotente) → listarlos. **Sin** strategy engine, **sin**
`hierarchy_node`, **sin** enumerar el contenido interno, **sin** jobs/Redis, **sin** IA.

### Trade-offs vs la Rev 1 (que traía hierarchy_node + strategy)
- **Se simplifica de verdad:** desaparece una tabla (`hierarchy_node`), un enum (`node_role`), y toda la tarea
  del strategy engine. El "mapeo" se reduce a "listar top-level y upsert-ear materias".
- **Menos llamadas a Notion:** solo Search top-level, no recorrido de árbol → sync trivial, cap irrelevante.
- **Costo:** cambia mi recomendación previa de "diferir `subject`": ahora **`subject` se migra en este slice**,
  porque es el hogar natural de los candidatos (antes ese rol lo cumplía `hierarchy_node`).
- **Riesgo:** la restricción subject-at-top se le impone al alumno; se mitiga con el page-picker + onboarding
  (§2.5). Aceptable y explícitamente elegido por el usuario.

**Corte confirmado:** materias candidatas. La **selección + enumeración de contenido (sources) + embeddings**
son el próximo slice (varias AI-gated).

---

## 5. Arquitectura adoptada

### 5.0 Topología (ASCII)
```
                     apps/api (Bun + Hono)  [EC2 + Docker en prod / docker-compose en dev]
  requireAuth ─▶ userId (tenant, text)
  GET  /api/connectors/notion/connect      ── 302 (state firmado) ──▶ Notion (page-picker)
  GET  /api/connectors/notion/callback   ◀── code ──
        exchangeCode → { access_token, refresh_token?, workspace }
        SecretStore.put(ref, creds) ──▶ connector_secret (ciphertext)   [dev AES-GCM / prod KMS]
        upsert user_connector(credentials_ref, workspace_id/name)
  POST /api/connectors/:id/sync (sincrónico)
        NotionClient.listTopLevel() ──(Search top-level, 3rps, 429)──▶ Notion
        upsert subject (candidatos) por UNIQUE(user_connector_id, external_id); soft-delete ausentes
  GET  /api/connectors/:id/subjects/candidates ─▶ SELECT subject WHERE imported=false AND deleted_at IS NULL
  DELETE /api/connectors/:id ─▶ disconnected_at (soft) [+ revoke best-effort]
        │
   Postgres: connector · user_connector · subject(slim) · connector_secret
```

### 5.1 Flujo OAuth del connector — **dedicado, separado del login (Decisión D-A)**
Endpoints bajo `requireAuth`, base `/api/connectors`:

| Método | Ruta | Función |
|---|---|---|
| `GET` | `/api/connectors/notion/connect` | `state` firmado ligado a `userId`; 302 a Notion. |
| `GET` | `/api/connectors/notion/callback` | Valida `state`; maneja `error=access_denied`; `exchangeCode`; `SecretStore.put`; **upsert** `user_connector` (por `user_id`+`workspace_id`). |
| `POST` | `/api/connectors/:userConnectorId/sync` | Descubre top-level y upsert-ea `subject` candidatos (sincrónico). Devuelve `SyncResult`. |
| `GET` | `/api/connectors/:userConnectorId/subjects/candidates` | Materias candidatas (`subject`, `imported=false`, `deleted_at IS NULL`). |
| `GET` | `/api/connectors` | `ConnectorSummary[]` del usuario. |
| `DELETE` | `/api/connectors/:userConnectorId` | Soft-disconnect (`disconnected_at`) + revoke best-effort. |

**Por qué NO reusar el token de login de Notion (respeta D3 del auth doc):** consentimiento distinto
("leé mis apuntes" ≠ "identificate"); ciclos de vida independientes (desconectar el connector no debe romper
el login); multi-workspace (una fila por workspace, no una identidad); blast radius acotado (el token del
connector vive en nuestro `SecretStore`, no en la tabla `account` de better-auth); y coherencia: D3 ya dijo
que `getAccessToken` "no se cablea a ningún connector". **Costura Drive 2.0:** rutas bajo
`/api/connectors/<kind>/…`; cambiar solo la impl de `Connector`.

### 5.2 Credenciales: `SecretStore` con envelope-encryption — **Decisión D-B**
`user_connector.credentials_ref` = **puntero opaco a secreto, NUNCA el token en claro**.

| Opción | Veredicto |
|---|---|
| AWS Secrets Manager (1 secreto/user_connector) | ❌ **$0.40/secreto/mes** × N alumnos × M workspaces = caro (alta cardinalidad). |
| SSM Parameter Store SecureString | ⚠️ Aceptable, pero throttling + 1 param/token. |
| **Envelope encryption en DB (recomendada)** | ✅ 1 CMK, ciphertext en Postgres, costo marginal, corre local sin AWS. |

`SecretStore` (interfaz en `connector-core`): `put/get/delete`. **Dev (este slice):** AES-256-GCM con clave de
env (`CONNECTOR_SECRET_KEY`), ciphertext en tabla `connector_secret`. **Prod (costura, no en el slice):** KMS
envelope (`GenerateDataKey` sobre 1 CMK; el `noeticai-ec2-role` obtiene `kms:GenerateDataKey`/`Decrypt`).
Precedente: better-auth ya cifra sus tokens (`encryptOAuthTokens`); acá usamos clave y tabla **propias del
dominio** (no mezclamos con `account`).

### 5.3 `packages/connector-core` — costura mínima (sin strategy)
Solo tipos/interfaces (pseudocódigo, **no** código de app). **Se elimina `HierarchyStrategy`** (ya no hay
strategy engine).
```
type ConnectorKind = "notion" | "gdrive"

interface ConnectorCredentials { accessToken; refreshToken?; workspaceId?; raw? }

interface SubjectCandidate {                 // objeto top-level compartido = materia
  externalId: string
  externalParentId: string | null            // "workspace" o id de database (si es fila de db)
  nodeType: "page" | "database"
  title: string | null
  raw: Record<string, unknown>
}

interface Connector {
  kind: ConnectorKind
  buildAuthorizationUrl(input: { state; redirectUri }): string
  exchangeCode(input: { code; redirectUri }): Promise<ConnectorCredentials>
  refresh?(creds): Promise<ConnectorCredentials>
  listTopLevel(creds): AsyncIterable<SubjectCandidate>   // Search top-level; NO recorre contenido
}

interface SecretStore { put(ref, creds); get(ref); delete(ref) }
```
Anti-sobre-abstracción: **una** impl de `Connector` (Notion), **una** de `SecretStore` (dev). Las interfaces
nombran la costura para Drive 2.0, no soportan plugins hipotéticos. El recorrido de contenido llega en el slice
de embeddings (será `listSources(subjectExternalId)` sobre `source` plano).

### 5.4 Descubrimiento de materias (reemplaza `map_hierarchy` + strategy)
Función determinística `discoverSubjects(topLevel: SubjectCandidate[])`:
- Objeto top-level tipo **page** con `parent.type == "workspace"` → **materia**.
- Objeto top-level tipo **database** compartido → sus **filas** son materias (regla sub-1).
- Upsert idempotente en `subject` por `UNIQUE(user_connector_id, external_id)`; soft-delete (`deleted_at`) de
  los que ya no aparecen (P10). Escribe `user_connector.last_synced_at`, `sync_cursor`.
- **Sin roles, sin árbol, sin IA.** Marca heurística de "posible anidamiento" (1 top-level con N hijos-página)
  para que la UI avise (§2.5), sin bloquear.

### 5.5 Migraciones del slice (orden; pipeline `generate → review .sql → commit → migrate`; `push` PROHIBIDO)
1. **Enums:** `connector_kind`, `node_type` (`page|database|folder|file`). **NO** `node_role` (retirado).
2. **`connector`** (config) + **seed** fila `notion` (`ON CONFLICT DO NOTHING`).
3. **`user_connector`** (FK `user_id text`, `credentials_ref`, `strategy_name`/`strategy_version` — se dejan
   como columnas nullables por compatibilidad con el data-model, aunque en el slice no se usan roles;
   `sync_cursor`, `last_synced_at`, `disconnected_at`, `workspace_id/name`).
4. **`subject` (slim, reformado por E1/E3):** `id`, `user_id text`, `user_connector_id`, `external_id`,
   `external_parent_id text NULL`, `node_type`, `name`, `imported boolean default false`,
   `processing_status default 'pending'`, `last_synced_at`, `deleted_at`, timestamps.
   `UNIQUE(user_connector_id, external_id)`; index `(user_connector_id) WHERE deleted_at IS NULL`.
   **Sin `hierarchy_node_id`** (E3).
5. **`connector_secret`** (ciphertext + iv + auth_tag + key_id + scheme_version) para `SecretStore`.

**Fuera del slice:** `hierarchy_node` (retirada), `unit`, `source`, `syllabus`, `chunk`, `atom*`,
`writeback_operation`, `job`, billing, y sus enums.

### 5.6 Contratos Zod (`packages/contracts`)
`ConnectorKind`, `NodeType` (page/database/…). **No** `NodeRole` (retirado). `SubjectCandidate`
(`{ id, externalId, title, nodeType, possiblyNested? }`), `SubjectCandidatesResponse`, `SyncResult`
(`{ topLevelSeen, subjectsUpserted, subjectsDeleted, warnings }`), `ConnectorSummary`. Enums SQL = fuente; Zod
= réplica 1:1.

### 5.7 Jobs/Redis — **Decisión D-C: NO en este slice**
El descubrimiento de materias solo consume Search top-level (pocas llamadas) → **sincrónico**, sin `job` ni
Redis (master T6 se difiere). La lógica se escribe como **función pura** para que un worker la reuse cuando
llegue el trabajo async real (embeddings). El riesgo residual (workspace enorme) ya no aplica: no recorremos
contenido en este slice.

---

## 6. Enmiendas propuestas al data-model maestro (ya anotadas como PENDIENTES en el doc maestro)
- **E1** — `unit` DERIVADO del syllabus (quitar `hierarchy_node_id`, `external_id`). **[ACEPTADA por el usuario]**
- **E2** — `source.subject_id NOT NULL` (evidencia plana bajo subject); `unit_id` opcional post-match. **[ACEPTADA]**
- **E3** — retirar `hierarchy_node` (árbol de roles), strategy engine (P3) y enum `node_role`; reemplazo =
  subject-top-level + espejo plano de `source`. **[ACEPTADA]**
- **E4** — restricción de producto: top-level compartido = materia (database → filas = materias). **[ACEPTADA]**
- **E5 — Writeback batch por página (append-oriented) [PROPUESTA, pendiente]** — ver §10. Detonada por la
  preocupación de performance de writeback del usuario. Verificada contra la API de Notion: no hay rewrite
  full-page ni batch block-update; sí `PATCH /blocks/{page_id}/children` (append ≤100 bloques/call).
  - **E5a** `source` = página (external_id = page_id); la región de un átomo vive en `chunk` (offsets +
    opcional `anchor_block_id`). Agrupar por página = `GROUP BY source_id`; **no** hace falta `page_external_id`.
  - **E5b** revisar **D1**: writeback = **append**, no rewrite full-page.
  - **E5c** `writeback_operation` **por-PÁGINA** (batch): `source_id`, `external_target_id`, `written_content_hash`
    **page-level post-escritura**, `idempotency_key`; se quitan `atom_id`/`atom_change_id` singulares.
  - **E5d** puente `writeback_operation_atom_change` (N `atom_change` ↔ 1 escritura de página).
  - **E5e** idempotencia = hash(`source_id` + set de `atom_change_id`); marcador `writeback_operation.id`
    embebido para reconciliar tras crash.
- Se **mantienen**: atoms desde syllabus (D2), coverage derivado (P5), créditos (D3), tenancy (D4), hashes
  (P9), soft-delete (P10), embeddings en `chunk` (P1, AI-gated). **P4/D1 se REVISAN** por E5.

> **Alcance:** E5 **NO** expande este slice — el writeback quedó cortado fuera (§4, cortamos en "mostrar
> materias candidatas"). E5 solo asegura que el modelo que congelamos **no se cierra la puerta** al write
> batch por página. `01-tasks.md` no cambia por E5.

---

## 7. Transversales
- **Seguridad:** token nunca en claro/logs; solo `credentials_ref`. `SecretStore` (AES-GCM dev / KMS prod).
  `state` OAuth firmado + `redirect_uri` allowlist. Tenancy: toda query filtra por `user_id` (desnorm.);
  `requireAuth` = origen del `userId`.
- **Rate limits Notion:** throttle ~3 rps + `Retry-After` en 429.
- **Observabilidad:** por sync: `userConnectorId`, `topLevelSeen/upserted/deleted`, 429/reintentos, duración,
  outcome, warnings de anidamiento. Sin contenido/PII.
- **Failure modes:** OAuth denegado → sin filas; token inválido → estado re-auth; sync a mitad → idempotente
  (upsert por external_id); desconexión → soft (`disconnected_at`).
- **Migración de datos:** ninguna (greenfield). Primera migración de dominio del repo.
- **Costo/escala:** ~0 incremental; sin Secrets Manager; KMS prod = 1 CMK trivial. Descubrimiento O(top-level).

---

## 8. `ai-advisor`: qué necesita y qué NO
- **Este slice NO tiene IA.** Ni chunking/embeddings/matching/completado.
- **Diferido y AI-gated (master A1–A4):** chunking, dimensión/modelo (Titan V2 @1024), matching atom↔chunk,
  inferencia de syllabus, completado.
- **Nota:** con E1–E4, una eventual **strategy de descubrimiento LLM-assisted** (para cuando la regla
  determinística no alcance) sería opcional y **requeriría `ai-advisor`** — fuera del slice, y menos necesaria
  ahora que subject-at-top es una regla explícita.

---

## 9. Preguntas abiertas / supuestos (requieren decisión del usuario)
1. **[NUEVA, la más importante] ¿Aprobás las enmiendas E1–E4** al data-model (units desde syllabus, source
   bajo subject, retiro de `hierarchy_node`/strategy/`node_role`, subject-at-top)? Es la base del slice
   adoptado y modifica el modelo aprobado.
2. **App OAuth del connector (bloquea E2E real, no el scaffolding):** ¿integración public de Notion
   **dedicada** al connector, separada del login, redirect `…/api/connectors/notion/callback`? Implica envs
   `NOTION_CONNECTOR_CLIENT_ID/SECRET`.
3. **Restricción subject-at-top:** ¿confirmás imponerla vía el page-picker de OAuth + onboarding, con el aviso
   de anidamiento como degradación? ¿O querés soportar materias anidadas desde ya (reintroduciría heurística)?
4. **SecretStore (D-B):** ¿envelope-encryption (dev AES-GCM / prod KMS) en vez de Secrets Manager?
5. **Rotación de token Notion (D-A):** ¿`refresh_token` habilitado o token no-expirable? (diseño soporta ambos).
6. **Desconexión:** ¿revoke del token en Notion (best-effort) además del soft-disconnect? (sugiero sí, best-effort).

> Nota vs Rev 1: **cae** la vieja pregunta "¿materializar `subject` o dejar candidatos en `hierarchy_node`?"
> — con E3 no hay `hierarchy_node`; los candidatos **son** filas `subject` (`imported=false`). La pregunta de
> "map sincrónico sin Redis" se mantiene resuelta (D-C) y es aún más clara.
7. **[NUEVA] ¿Aprobás la enmienda E5** (writeback batch por-página, append-oriented; `writeback_operation`
   por-página + puente a `atom_change`; revisión de D1 a append)? No afecta este slice; congela el modelo de
   writeback para el futuro sin cerrar puertas.

---

## 10. Verificación de la preocupación de writeback batch por página (fuera del slice)

El usuario quiere validar, **antes de congelar el modelo Rev 2**, que se pueda **agrupar por página** los
átomos a completar y escribir **una vez por página**. Evaluado en serio contra la API de Notion (Context7,
`Notion-Version 2026-03-11`) y el modelo Rev 2.

### 10.1 Hecho duro de la API que corrige la premisa
D1 asume "traer la page completa, editarla in-memory y **re-escribir la page**". **Notion no ofrece eso:** no
hay endpoint para reescribir el body de una página ni un **batch block-update**. Lo que hay:
- `PATCH /v1/blocks/{block_id}` — actualiza **UN** bloque (uno por llamada; sin batch).
- `PATCH /v1/blocks/{page_id}/children` — **append de hasta 100 bloques en UNA llamada** (con `position:
  after_block|start|end`). **Esta es la primitiva batch real.**
- No hay transacción multi-bloque; cada `PATCH` es independiente.

**Consecuencia:** completar un átomo debe modelarse como **APPEND** de bloques (el conocimiento faltante), no
como rewrite del texto del alumno. Y el append **batchéa naturalmente**: N completados a la misma página → una
llamada de append (≤100 bloques). Editar bloques existentes en cambio **no** batchéa (N `PATCH`), pero **no es
lo que necesitamos** para "completar" (append de lo faltante). Append además es **aditivo** → no clobbea
ediciones concurrentes del alumno (a diferencia del rewrite). Es estrictamente mejor que D1.

### 10.2 Respuestas a las 4 sub-preguntas
1. **Granularidad (`source` = página o bloque?):** **página.** `source.external_id` = page_id (E5a). La
   región/bloque de cada átomo vive a nivel **`chunk`** (`char_start/char_end`, + opcional `anchor_block_id`
   para posicionar el append con `after_block`). Un `source`-por-bloque sería la forma equivocada: rompería el
   group-by y multiplicaría filas.
2. **Agrupar por página:** **sí, natural.** Como `source` = página, `atom_source → source` da la página
   contenedora de cada átomo, y el batch es `GROUP BY source_id` (page_id). **No** se necesita
   `page_external_id`: `source.external_id` **es** la página. (Solo lo necesitaríamos si `source` fuese un
   bloque — razón extra para que `source` sea la página.)
3. **Choque con `written_content_hash` (P4/D1):** **el usuario tiene razón, el modelo actual se rompe acá.**
   `writeback_operation` per-átomo con hash per-átomo **no** compara 1:1 contra el `content_hash` de la página
   en el re-sync; y N ops con el mismo hash de página es redundante/racy. **Ajuste (E5c/E5d):** separar en
   **N `atom_change`** (audit per-átomo, intacto) **+ 1 `writeback_operation` POR-PÁGINA** con
   `written_content_hash` **page-level** (computado **re-leyendo** el resultado post-escritura, para 1:1 con el
   fetch del re-sync) + **puente** `writeback_operation_atom_change`. Anti-loop en re-sync: `source.content_hash`
   fresco **==** último `writeback_operation.written_content_hash` ⇒ lo escribimos nosotros ⇒ skip; difiere ⇒
   lo tocó el alumno ⇒ re-medir coverage. **1:1 a nivel página, consistente.**
   - **Idempotencia (E5e):** `idempotency_key` = hash(`source_id` + set ordenado de `atom_change_id` del flush).
     El flush es un **snapshot congelado** en la fila `pending`; reintento reusa la fila (no re-escribe); un
     átomo que entró tarde **no** estaba en el set → entra al **próximo** flush (no se pierde). Como el append
     de Notion **no** es idempotente nativamente, se embebe un **marcador estable** (`writeback_operation.id`)
     en el contenido escrito para poder **reconciliar** si un crash dejó la duda de si ya se aplicó.
4. **Concurrencia:** el modelo **lo permite**. Antes de escribir, comparar un `content_hash` fresco de la
   página vs el baseline; como el writeback es **append (aditivo)**, ediciones del alumno en otras partes de la
   página **no** entran en conflicto. La política concreta (re-leer / re-aplicar / abortar el batch) se decide
   en la fase de writeback; el modelo no la bloquea.

### 10.3 Veredicto
**El modelo Rev 2 (plano) SÍ soporta el group-by-página de forma natural** (porque `source` = página;
`atom_source → source` da la página). **Pero el sub-sistema de writeback necesita un ajuste (E5):** el
`writeback_operation` per-átomo del data-model **no** soporta la escritura batch por-página sin romper el
anti-loop — **el usuario tiene razón**. La forma correcta es `writeback_operation` **por-página** + puente a
`atom_change`, con hash page-level, y **revisar D1** de "rewrite full-page" a **append** (que además es lo
único que la API de Notion permite hacer en batch, y es más seguro ante concurrencia).

---

**Plan listo para aprobación (Rev 2).** Recomendado: connector de Notion con **flow OAuth dedicado** (respeta
D3), **`SecretStore` envelope-encryption** (no Secrets Manager), `packages/connector-core` con interfaz mínima
**sin strategy engine**, **descubrimiento determinístico de materias** (subject-at-top, sin `hierarchy_node`,
sin roles, sin IA), **sincrónico** (sin jobs/Redis), cortando en **mostrar materias candidatas**. Requiere
aprobar las **enmiendas E1–E4** al data-model. Lane única **backend/shared**. Sin bloqueo de `ai-advisor`.
