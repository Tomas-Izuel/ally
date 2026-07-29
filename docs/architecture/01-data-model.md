# ally — Modelo de datos corregido (schema completo)

> Documento hermano de [`00-planning.md`](./00-planning.md). Notación DDL-ish (Postgres 16 + pgvector).
> No es una migración final: es el contrato de datos a implementar en pasos atómicos por `backend-engineer`.
> Convención: `snake_case`, PK `id uuid default gen_random_uuid()`, `created_at`/`updated_at timestamptz`.
> Leyenda de clase: **[ESPEJO]** = refleja el connector (se sincroniza) · **[DERIVADO]** = lo calculamos nosotros.

---

## Changelog de enmiendas — Rev 3 (2026-07-14)

> Este documento **fue actualizado en sus tablas** (ya no es solo un banner de propuestas). Origen: challenge
> del usuario a la jerarquía + insumos del `ai-advisor`, durante el pipeline del connector de Notion
> ([`docs/pipelines/2026-07-14-notion-connector/00-architecture.md`](../pipelines/2026-07-14-notion-connector/00-architecture.md) §2 y §10).
> Resumen revisable de un vistazo de qué cambió respecto de la versión aprobada (Rev 2):

| # | Estado | Cambio | Dónde |
|---|--------|--------|-------|
| **E1** | ✅ APLICADA | `unit` pasa a **DERIVADO** (del syllabus); se quitan `unit.hierarchy_node_id` y `unit.external_id`. | §3 `unit`, diagrama, §8 |
| **E2** | ✅ APLICADA | `source.subject_id` **NOT NULL** (evidencia plana bajo subject); `source.unit_id` **nullable** (post-match); se quita `source.hierarchy_node_id`. | §3 `source`, diagrama |
| **E3** | ✅ APLICADA | Se **elimina `hierarchy_node`**, el enum **`node_role`** y el **strategy engine (P3)**. `subject` pierde `hierarchy_node_id` y gana `imported`. Reemplazo: subject-at-top + espejo plano de `source`. Se retiran referencias colgadas (`job_type.map_hierarchy`→`discover_subjects`; `processing_status.mapping`→`discovering`; `user_connector.strategy_*` eliminadas). | §0, §2, §3, §7, diagrama |
| **E4** | ✅ APLICADA | Restricción de producto: top-level compartido = materia (database ⇒ filas = materias). | §2, §3 `subject` |
| **E5** | ✅ APLICADA | Writeback **por-página (append)**: `writeback_operation` batch + puente `writeback_operation_atom_change`; **D1/P4 revisados** (append, no rewrite; anti-loop a nivel página). | §6, §8, diagrama |
| **E6** | ✅ APLICADA (con decisiones propias, ver abajo) | Insumos del `ai-advisor`: `atom.statement`/`criteria`; versionado del juicio de coverage; `chunk.heading_path`; semántica de `atom_source`. | §4, §5, §8 |
| **D7** | ⚠️ DECISIÓN DE PRODUCTO **ABIERTA** | Con rúbrica discreta, umbral 95 ≡ exigir ~100. **`COVERAGE_THRESHOLD` NO se toca** hasta que el usuario decida. | ver §11 |

### Decisiones de diseño que tomó el `software-architect` sobre E6 (marcadas donde difiero del insumo)
- **`atom.criteria` → `jsonb` (NO tabla `atom_criterion`).** Justificación: por D2 la rúbrica se **rehace
  entera** con cada versión de syllabus (no tiene ciclo de vida ni identidad propia, no hay FK que apunte a un
  criterio individual, no se consulta cross-atom en v1). Una tabla agregaría joins y migraciones para cero
  beneficio. Si a futuro hace falta analítica por-criterio entre átomos, se promueve a tabla. **Acepto el
  insumo del ai-advisor.**
- **Versionado del juicio de coverage → tabla de audit `match_result` (NO `atom.coverage_detail jsonb`).**
  *Difiero hacia la opción "más limpia" que el propio insumo señalaba.* Justificación: el coverage se **re-mide**
  en cada re-sync / cambio de material (D5) ⇒ las mediciones tienen **historial natural**. Meter
  `judge_model`/`judge_prompt_version`/`criteria_results`/`missing_aspects` como jsonb creciente en `atom`
  bloatearía la fila y perdería el historial por-medición. `match_result` (una fila por medición) da audit,
  comparación temporal y mantiene `atom` liviano. `atom.coverage`/`atom.status` quedan como **caché del último
  `match_result`** (mismo patrón ledger↔caché que ya usa `user_plan`). Ver §5.
- **`atom_source` = solo evidencia citada por el juez** (no el top-k crudo). `similarity_score` = metadato de
  retrieval; `covered_criteria jsonb` opcional; `match_result_id` liga la citación a la medición que la produjo.
- **`atom.content_hash` cubre `name`+`statement`+`criteria`** (versión/identidad del átomo). *Refinamiento
  propio:* el **re-embed** se dispara específicamente cuando cambia el **`statement`** (que es lo único que se
  embedea), no cualquier cambio del hash — ver §8.
- **Sin cambios de embedding:** **NO** hay múltiple embedding por átomo; dimensión **1024** se mantiene; índice
  **HNSW cosine** se mantiene. Confirmado.
- **`node_type` se conserva** (aunque muera `hierarchy_node`): lo usan `subject` (page|database) y `source`
  (page|file|…) para distinguir el tipo del objeto remoto. `node_role` sí se elimina.

---

## Changelog de enmiendas — Rev 4 (2026-07-29)

> Origen: pipeline del **flujo agéntico de completado**
> ([`docs/pipelines/2026-07-29-agentic-completion-flow/`](../pipelines/2026-07-29-agentic-completion-flow/) —
> `ai-advisory.md` §4, `00-architecture.md` §6.1 y `04-amendments.md` S1/S4/S5).
> Las cuatro enmiendas **están aplicadas en las tablas de este documento**.

| # | Estado | Cambio | Dónde |
|---|--------|--------|-------|
| **E7a** | ✅ APLICADA | `match_result` gana **`phase`** (`sync` \| `completion_final`) y **`job_id`**. *Decisión del architect: difiere del insumo del `ai-advisor` en el uso* — los juicios **intermedios** del loop **NO escriben `match_result`** (viven en `agent_step`), así el caché `atom.coverage` **no puede** corromperse, en vez de depender de que toda query recuerde filtrar. Por eso `phase` tiene **dos** valores, no tres. | §5 `match_result`, diagrama |
| **E7b** | ✅ APLICADA | `atom_change` gana **`verification jsonb`** — audita **por qué** un completado no se escribió (contradicciones, precisión de citación). Barato y es lo que hace debuggeable el piso de confianza. | §5 `atom_change`, diagrama |
| **E8** | ✅ APLICADA | `plan` gana **`can_complete boolean`**. Decisión de producto: **el juez (medición de coverage) es gratuito; el completado es del plan pago.** `max_credits = 0` **no** alcanza como gate: conflaciona "sin créditos este mes" (→ recargar) con "tu plan no lo incluye" (→ upgradear), que necesitan UX y error distintos. | §1 `plan`, §12, diagrama |
| **E9** | ✅ APLICADA | `match_result` gana **`evidence_hash`** — hash del top-k que produjo la medición. Habilita el **gate de evidencia**: si la evidencia de un átomo no cambió, **no se llama al juez** y el coverage cacheado queda intacto. | §5 `match_result`, §8, §12 |

### Nota de diseño sobre E8/E9

- **`plan.can_complete` es una columna booleana, no `features jsonb`.** Hoy hay **exactamente una** capacidad
  gateada; un jsonb invita a un framework de feature-flags que nadie pidió y que no se puede constrainear en SQL.
  Si aparece una segunda capacidad, se promueve entonces. *(Mismo criterio que E6 usó para `atom.criteria jsonb`
  —sin ciclo de vida propio ⇒ jsonb— aplicado en sentido inverso: dominio cerrado y consultado en el path de
  autorización ⇒ columna.)*
- **`evidence_hash` vive en `match_result`, no en `atom`.** Pertenece a **una medición**, igual que `judge_model`
  y `judge_prompt_version`. En `atom` sería otro caché que invalidar a mano y rompería la comparación histórica.
- Los **caps de metering** del free tier (subjects, frecuencia) **no se añaden todavía**: dependen de decisiones
  de producto abiertas (ver [`03-pricing-and-plans.md`](./03-pricing-and-plans.md) §6). No inventar columnas antes.

---

## Diagrama (Mermaid ER)

> Vista de relaciones. `user_id` es el **tenant** y está desnormalizado en casi toda entidad (D4/P8);
> para no saturar el diagrama, esas aristas de tenancy se omiten y se muestran solo las FK estructurales.
> `M` = espejo del connector · `D` = derivado nuestro.

```mermaid
erDiagram
    user ||--o{ user_plan : tiene
    user ||--o{ user_connector : conecta
    plan ||--o{ user_plan : contrata
    user_plan ||--o{ invoice : factura
    user_plan ||--o{ credit_transaction : "ledger (hold→commit|release)"
    connector ||--o{ user_connector : instancia

    user_connector ||--o{ subject : "descubre (top-level = materia, E3/E4)"

    subject ||--o{ syllabus : "versiona (is_current)"
    subject ||--o{ unit : "agrupa (units DEL SYLLABUS, E1)"
    subject ||--o{ source : "material plano (evidencia, E2)"

    subject ||--o{ chunk : "filtro tenant"
    unit ||--o{ chunk : "desnorm (nullable, post-match)"
    source ||--o{ chunk : "chunkea (source_kind='source')"
    syllabus ||--o{ chunk : "chunkea (source_kind='syllabus')"

    unit ||--o{ atom : descompone
    atom ||--o{ match_result : "mide coverage (audit, E6)"
    match_result ||--o{ atom_source : "cita evidencia"
    atom ||--o{ atom_source : evidencia
    chunk ||--o{ atom_source : respalda
    source ||--o{ atom_source : respalda

    atom ||--o{ atom_change : "audit completados"
    job ||--o{ atom_change : produce
    atom_change ||--o{ atom_change_source : usa
    chunk ||--o{ atom_change_source : citado

    source ||--o{ writeback_operation : "append batch por PÁGINA (E5)"
    writeback_operation ||--o{ writeback_operation_atom_change : "N atom_change ↔ 1 escritura"
    atom_change ||--o{ writeback_operation_atom_change : incluido_en

    user {
        text id PK
        text email UK
    }
    plan {
        uuid id PK
        int max_credits
        int price_cents
        bool can_complete "gate del completado (E8)"
        int version
        bool active
    }
    user_plan {
        uuid id PK
        text user_id FK
        uuid plan_id FK
        int available_credits "caché ledger"
        int held_credits "caché ledger"
        int used_credits "caché ledger"
    }
    invoice {
        uuid id PK
        uuid user_plan_id FK
        int amount_cents
        enum status "open|paid|failed|refunded"
        text provider_ref
    }
    credit_transaction {
        uuid id PK
        uuid user_plan_id FK
        enum kind "topup|hold|commit|release|adjust"
        int amount
        uuid hold_group_id "liga hold↔commit/release"
        text idempotency_key UK
    }
    connector {
        uuid id PK
        enum kind "notion|gdrive"
    }
    user_connector {
        uuid id PK
        text user_id FK
        uuid connector_id FK
        text credentials_ref
        text workspace_id
        text sync_cursor "last_edited_time"
        ts disconnected_at "soft"
    }
    subject {
        uuid id PK "M"
        text user_connector_id FK
        text external_id "UK(uc,ext_id)"
        enum node_type "page|database"
        text external_parent_id
        text name
        bool imported "candidato→importado"
        enum processing_status
        ts deleted_at
    }
    syllabus {
        uuid id PK "M"
        uuid subject_id FK
        int version "UK(subject,version)"
        text s3_key
        text file_hash
        bool is_current
    }
    unit {
        uuid id PK "D (del syllabus, E1)"
        uuid subject_id FK
        text name
        int order_index
        enum processing_status
    }
    source {
        uuid id PK "M"
        uuid subject_id FK "NOT NULL (E2)"
        uuid unit_id FK "NULL, post-match (E2)"
        text external_id "UK(subject,ext_id)"
        enum node_type "page|file|…"
        text external_parent_id
        text content_hash
        text s3_key
        ts deleted_at
    }
    chunk {
        uuid id PK "D"
        uuid subject_id FK
        uuid unit_id FK "NULL"
        uuid source_id FK "xor syllabus_id"
        uuid syllabus_id FK
        int chunk_index
        text heading_path "prefijo contextual (E6)"
        text anchor_block_id "posición writeback (E5)"
        text content
        vector embedding "vector(1024) HNSW cosine"
        text content_hash
    }
    atom {
        uuid id PK "D"
        uuid unit_id FK
        text name "etiqueta corta UI"
        text statement "2–4 oraciones; SE EMBEDEA (E6)"
        jsonb criteria "rúbrica [{key,text,weight}] (E6)"
        enum status "absent|mentioned|present (caché)"
        numeric coverage "caché del último match_result"
        vector embedding "del statement"
        text content_hash "name+statement+criteria"
        enum processing_status
    }
    match_result {
        uuid id PK "D, audit por medición (E6)"
        uuid atom_id FK
        uuid job_id FK "E7a"
        enum phase "sync|completion_final (E7a)"
        enum status "absent|mentioned|present"
        numeric coverage
        text judge_model
        text judge_prompt_version
        text evidence_hash "gate de evidencia (E9)"
        jsonb criteria_results
        jsonb missing_aspects
        ts matched_at
    }
    atom_source {
        uuid id PK "D, N:M — evidencia CITADA (E6)"
        uuid atom_id FK
        uuid match_result_id FK
        uuid source_id FK
        uuid chunk_id FK "UK(atom,chunk)"
        jsonb covered_criteria
        numeric similarity_score "metadato retrieval"
    }
    atom_change {
        uuid id PK "D"
        uuid atom_id FK
        uuid job_id FK
        text content
        numeric confidence
        jsonb verification "por qué no se escribió (E7b)"
        int credits_used
        numeric coverage_before
        numeric coverage_after
    }
    atom_change_source {
        uuid atom_change_id PK "FK"
        uuid chunk_id PK "FK"
    }
    writeback_operation {
        uuid id PK "D, por PÁGINA (E5)"
        uuid source_id FK "la página"
        text external_target_id "= source.external_id"
        text written_content_hash "page-level, post-escritura"
        enum status "pending|applied|failed|reverted"
        text idempotency_key UK
    }
    writeback_operation_atom_change {
        uuid writeback_operation_id PK "FK"
        uuid atom_change_id PK "FK"
    }
    job {
        uuid id PK "D"
        enum type
        enum status "queued|running|succeeded|failed|cancelled"
        text target_type
        uuid target_id
        int attempts
        text idempotency_key UK
    }
```

---

## 0. Extensiones y enums

```sql
create extension if not exists vector;      -- pgvector
create extension if not exists pgcrypto;     -- gen_random_uuid()

create type connector_kind    as enum ('notion','gdrive');
create type node_type         as enum ('page','database','folder','file');  -- E3: se CONSERVA (subject/source); node_role SE ELIMINA
create type atom_status        as enum ('absent','mentioned','present');
create type processing_status  as enum ('pending','discovering','inferring','embedding','matching','ready','error');  -- E3: 'mapping'→'discovering'
create type job_type           as enum ('discover_subjects','infer_syllabus','embed_sources','match_atoms','complete_atom','writeback','resync');  -- E3: 'map_hierarchy'→'discover_subjects'
create type job_status         as enum ('queued','running','succeeded','failed','cancelled');
create type credit_txn_kind    as enum ('topup','hold','commit','release','adjust');
create type writeback_status   as enum ('pending','applied','failed','reverted');
create type invoice_status     as enum ('open','paid','failed','refunded');
create type match_phase        as enum ('sync','completion_final');  -- E7a (Rev 4): NO existe 'completion_iter' — los juicios intermedios viven en agent_step, no acá
```

> Estos enums son la **fuente única** y se replican como Zod en `packages/schemas`.
> **E3 (Rev 3):** se elimina `node_role` (no hay strategy engine ni roles). `node_type` **se conserva**
> (distingue el tipo del objeto remoto en `subject`/`source`). Se renombran los valores que referían a la
> jerarquía retirada: `job_type.map_hierarchy → discover_subjects`, `processing_status.mapping → discovering`.

---

## 1. Identidad y billing (DERIVADO)

> **Enmienda 2026-07-13 (planning de auth API-side):** la tabla `user` **es la de better-auth**
> (ver `docs/pipelines/2026-07-13-auth-api/`). Su `id` es **`text`** (no `uuid`), autogenerado por
> better-auth. **Consecuencia:** **todas** las columnas `user_id` de este documento (en `user_plan`,
> `user_connector`, `subject`, `unit`, `source`, `chunk`, `atom`, `match_result`, `atom_change`,
> `writeback_operation`, `job`, …) son **`text` FK → `user.id`**, no `uuid`. El resto de PKs del dominio
> siguen siendo `uuid gen_random_uuid()`; solo cambia el tipo de la FK de tenant. La tabla incorpora además
> las columnas de better-auth (`name`, `email_verified`, `image`). No se crea acá: la crea el pipeline de
> auth (better-auth `generate` → drizzle-kit).

### `user` [DERIVADO — owned by better-auth]
| col | tipo | constraints |
|-----|------|-------------|
| id | text | PK (generado por better-auth) |
| email | text | NOT NULL, UNIQUE |
| name | text | NULL |
| email_verified | boolean | NOT NULL default false |
| image | text | NULL |
| created_at | timestamptz | NOT NULL default now() |
| updated_at | timestamptz | NOT NULL default now() |

> `user_id` (tipo **`text`**) actúa como **tenant** en todo el sistema (D4).

### `plan` [DERIVADO]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| name | text | NOT NULL |
| max_credits | integer | NOT NULL |
| price_cents | integer | NOT NULL |
| currency | char(3) | NOT NULL default 'USD' |
| billing_interval | text | NOT NULL check in ('monthly','yearly') |
| can_complete | boolean | NOT NULL default **false** (**E8** — ¿este plan puede ejecutar `complete_atom` + `writeback`?) |
| version | integer | NOT NULL default 1 |
| active | boolean | NOT NULL default true |

> `version`: al cambiar precio se crea fila nueva; los `user_plan` viejos apuntan a su versión contratada.

> **E8 (Rev 4) — capacidad vs cantidad.** `max_credits` es una **cantidad**; `can_complete` es una **capacidad**.
> Plan free = `price_cents = 0`, `max_credits = 0`, `can_complete = false`. El juez (medición de coverage) corre
> en **todos** los planes; solo el completado está gateado. **No usar `max_credits = 0` como gate**: bloquearía
> mecánicamente (sin créditos no hay `hold`) pero conflacionaría "te quedaste sin créditos" con "tu plan no lo
> incluye" — necesitan mensaje y error distintos (`insufficient_credits` ≠ `plan_upgrade_required`), y haría
> imposible dar completados de prueba en free. Ver §12 y
> [`03-pricing-and-plans.md`](./03-pricing-and-plans.md).

### `user_plan` [DERIVADO]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_id | uuid | NOT NULL, FK→user(id) |
| plan_id | uuid | NOT NULL, FK→plan(id) |
| available_credits | integer | NOT NULL default 0 |
| held_credits | integer | NOT NULL default 0 |
| used_credits | integer | NOT NULL default 0 |
| last_pay_at | timestamptz | NULL |
| created_at / updated_at | timestamptz | NOT NULL |

> `available/held/used` son **cachés derivables** del ledger (`credit_transaction`). El ledger es la verdad.

### `invoice` [DERIVADO]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_plan_id | uuid | NOT NULL, FK→user_plan(id) |
| amount_cents | integer | NOT NULL |
| currency | char(3) | NOT NULL |
| status | invoice_status | NOT NULL default 'open' |
| provider_ref | text | NULL (id de pago de **Mercado Pago**, D6) |
| details | jsonb | NULL |
| issued_at | timestamptz | NOT NULL default now() |

> **Mercado Pago (D6):** `provider_ref` guarda el `payment.id` de MP. El `status` se actualiza por **webhook**
> (approved→paid, rejected→failed, refunded→refunded, pending→open), no por polling. El webhook debe ser
> **idempotente** (un evento repetido no acredita dos veces) y acredita créditos vía `credit_transaction kind='topup'`.

### `credit_transaction` [DERIVADO] — ledger append-only (D3)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_plan_id | uuid | NOT NULL, FK→user_plan(id) |
| kind | credit_txn_kind | NOT NULL |
| amount | integer | NOT NULL (signo según kind) |
| ref_type | text | NULL (p.ej. 'atom_change','job') |
| ref_id | uuid | NULL |
| hold_group_id | uuid | NULL (liga hold↔commit/release) |
| idempotency_key | text | NOT NULL |
| created_at | timestamptz | NOT NULL default now() |

Constraints:
- `UNIQUE(idempotency_key)` — un reintento de job NO cobra dos veces.
- Flujo: `hold` (reserva) → `commit` (confirma, on success) \| `release` (devuelve, on failure), ligados por `hold_group_id`.
- `used_credits = Σ commit`, `held_credits = Σ hold − Σ(commit+release)`, `available = topup+adjust − held − used`.

---

## 2. Connector y descubrimiento de materias (E3/E4)

> **E3 (Rev 3):** `hierarchy_node` (árbol de roles) y el strategy engine **se eliminan**. El descubrimiento de
> materias es una regla determinística (E4): el **objeto top-level compartido** en el OAuth de Notion **es** una
> materia; si el top-level compartido es una **database**, cada fila es una materia. No hay interpretación de
> layout ni roles intermedios.

### `connector` [config]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| kind | connector_kind | NOT NULL |
| name | text | NOT NULL |

### `user_connector` [ESPEJO/config]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_id | text | NOT NULL, FK→user(id) |
| connector_id | uuid | NOT NULL, FK→connector(id) |
| credentials_ref | text | NOT NULL (puntero a secreto, NO el token en claro) |
| workspace_id | text | NULL (workspace de Notion; múltiples ⇒ múltiples filas) |
| workspace_name | text | NULL |
| sync_cursor | text | NULL (`last_edited_time` de Notion / Drive changes) |
| last_synced_at | timestamptz | NULL |
| disconnected_at | timestamptz | NULL (soft-disconnect, P10) |
| created_at / updated_at | timestamptz | NOT NULL |

> **E3 (Rev 3):** se eliminan `strategy_name` y `strategy_version` (no hay strategy engine). El viejo campo
> suelto `connector_hierarchy` ya estaba eliminado. *(El pipeline Rev 2 de Notion, `01-tasks.md` T3, los listaba
> "por compatibilidad"; ya no son necesarios y pueden omitirse en la migración.)*

> **`hierarchy_node` — ELIMINADA (E3).** Su función de espejo la cubren ahora `subject` (materias top-level) y
> `source` (espejo plano de las páginas de contenido). El árbol intermedio se reconstruye **en memoria** al
> sincronizar (para navegar la API de Notion) pero **no se persiste** como estructura con roles.

---

## 3. Materia, unidad, source, syllabus

> **Clases (Rev 3):** `subject` = **[ESPEJO]** (materia top-level del connector) · `source` = **[ESPEJO]**
> (página/documento de evidencia) · `syllabus` = **[ESPEJO]** (archivo subido) · `unit` = **[DERIVADO]** del
> syllabus (E1). Ya **no** hay `hierarchy_node_id` en ninguna de estas tablas (E3).

### `subject` [ESPEJO] — materia = objeto top-level compartido (E3/E4)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_id | text | NOT NULL, FK→user(id) (tenant) |
| user_connector_id | uuid | NOT NULL, FK→user_connector(id) |
| external_id | text | NOT NULL (page_id o row-page_id de una database top-level) |
| external_parent_id | text | NULL (`workspace` o id de la database contenedora) |
| node_type | node_type | NOT NULL (`page` \| `database`) |
| name | text | NOT NULL |
| imported | boolean | NOT NULL default false (candidato → importado al confirmar el alumno) |
| processing_status | processing_status | NOT NULL default 'pending' |
| last_synced_at | timestamptz | NULL |
| deleted_at | timestamptz | NULL |
| created_at / updated_at | timestamptz | NOT NULL |

Constraints: `UNIQUE(user_connector_id, external_id)`; index `(user_connector_id) where deleted_at is null`.
> **E3/E4:** se quita `hierarchy_node_id`. Los **candidatos** son filas `subject` con `imported=false`; al
> confirmarlos el alumno pasan a `imported=true`. Ownership: subject → user_connector → user.
> **`coverage` NO se almacena aquí** — derivado on-read desde atoms (P5).

### `syllabus` [ESPEJO] — versionado simple (D2)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| subject_id | uuid | NOT NULL, FK→subject(id) |
| user_id | uuid | NOT NULL (tenant) |
| version | integer | NOT NULL default 1 |
| name | text | NOT NULL |
| s3_bucket | text | NOT NULL |
| s3_key | text | NOT NULL |
| content_type | text | NULL |
| file_hash | text | NOT NULL |
| is_current | boolean | NOT NULL default true |
| created_at | timestamptz | NOT NULL default now() |

Constraints: `UNIQUE(subject_id, version)`; parcial `UNIQUE(subject_id) where is_current`.
> Sin embeddings aquí. Si se chunkéa el syllabus, sus vectores van a `chunk` (source_kind='syllabus').
> Nueva versión ⇒ re-inferencia total de la materia (D2): invalida units/atoms/chunks derivados.

### `unit` [DERIVADO — del syllabus (E1)]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| subject_id | uuid | NOT NULL, FK→subject(id) |
| user_id | text | NOT NULL (tenant) |
| name | text | NOT NULL |
| order_index | integer | NULL (orden dentro del programa) |
| processing_status | processing_status | NOT NULL default 'pending' |
| created_at / updated_at | timestamptz | NOT NULL |

> **E1 (Rev 3):** `unit` **ya no es ESPEJO del connector**. Se **quitan** `hierarchy_node_id` y `external_id`.
> Los `unit` los **crea `infer_syllabus`** a partir del syllabus (la verdad del programa), no del árbol de
> notas del alumno. Nueva versión de syllabus (D2) ⇒ se rehacen units/atoms/chunks derivados desde cero.
> Ya **no** tiene `content_hash` "derivado de sources" (esa lógica pertenecía al viejo espejo; el hash de
> re-sync vive ahora en `source`, ver §8). `coverage` NO se almacena — derivado on-read (P5).

### `source` [ESPEJO] — material del alumno = **página/documento (E2/E5a)**
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| subject_id | uuid | **NOT NULL**, FK→subject(id) (evidencia plana bajo la materia, E2) |
| unit_id | uuid | **NULL**, FK→unit(id) (se completa **post-match**, opcional, E2) |
| user_id | text | NOT NULL (tenant) |
| external_id | text | NOT NULL (**= page_id de Notion / file_id de Drive**, E5a) |
| node_type | node_type | NOT NULL (`page` \| `file` \| …) |
| external_parent_id | text | NULL (page/carpeta contenedora — metadata de ruta) |
| name | text | NOT NULL |
| content_hash | text | NULL (hash del contenido normalizado remoto, §8) |
| s3_bucket | text | NULL (si guardamos el binario) |
| s3_key | text | NULL |
| last_synced_at | timestamptz | NULL |
| deleted_at | timestamptz | NULL |
| created_at / updated_at | timestamptz | NOT NULL |

Constraints: `UNIQUE(subject_id, external_id)`; index `(subject_id) where deleted_at is null`.
> **E2 (Rev 3):** `source` cuelga de **`subject`** (no de `unit`); `unit_id` es **nullable** y se completa
> post-match si el matching lo asocia a una unit. Se **quita** `hierarchy_node_id`.
> **E5a:** un `source` es una **página** (Notion) / documento (Drive) — **no** un bloque. La región/offset de un
> átomo dentro de la página vive a nivel `chunk` (`char_start`/`char_end` + `anchor_block_id`). Esto hace que
> "agrupar por página" para el writeback batch sea `GROUP BY source_id` (§6). Sin embeddings acá (van a `chunk`).

---

## 4. Embeddings y RAG (DERIVADO) — resuelve la duda central (P1)

### `chunk` [DERIVADO] — 1 vector por fragmento
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_id | uuid | NOT NULL (tenant — filtro antes de la búsqueda, P8) |
| subject_id | uuid | NOT NULL, FK→subject(id) (desnorm. para filtro) |
| unit_id | uuid | NULL, FK→unit(id) (desnorm.) |
| source_kind | text | NOT NULL check in ('source','syllabus') |
| source_id | uuid | NULL, FK→source(id) |
| syllabus_id | uuid | NULL, FK→syllabus(id) |
| chunk_index | integer | NOT NULL |
| char_start | integer | NULL |
| char_end | integer | NULL |
| heading_path | text | NULL (**E6** — ruta de headings de la página, prefijo contextual) |
| anchor_block_id | text | NULL (**E5** — block id de origen, para posicionar el append del writeback) |
| content | text | NOT NULL (texto del chunk — necesario para el contexto RAG) |
| token_count | integer | NULL |
| content_hash | text | NOT NULL (sobre `heading_path`+`content`, §8 — no re-embedar si no cambió) |
| embedding | vector(1024) | NOT NULL (Titan V2 @1024) |
| embedding_model | text | NOT NULL |
| embedding_version | text | NOT NULL |
| created_at | timestamptz | NOT NULL default now() |

Constraints e índices:
- check: exactamente uno de `source_id`/`syllabus_id` no nulo, coherente con `source_kind`.
- `UNIQUE(source_kind, source_id, syllabus_id, chunk_index, embedding_version)`.
- `create index on chunk using hnsw (embedding vector_cosine_ops);`
- index compuesto `(user_id, subject_id)` para filtro pre-similitud (subject-scoped; `unit_id` es nullable).

> **E6 (Rev 3, confirmado con ai-advisor):** el embedding se computa sobre **`prefijo(heading_path) + content`**
> (si cambia el título/heading de la página, cambia el hash y se re-embedea — comportamiento correcto, §8).
> **Sin cambios de infraestructura de embedding:** dimensión **1024** (Titan V2) se mantiene; índice **HNSW
> cosine** se mantiene; **no** hay múltiple embedding por chunk. Estrategia de chunking y política de
> `embedding_version` (migración de modelo) siguen siendo del `ai-advisor` en su fase.

---

## 5. Átomos (DERIVADO)

### `atom` [DERIVADO] — inferido del syllabus (E6)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| unit_id | uuid | NOT NULL, FK→unit(id) |
| user_id | text | NOT NULL (tenant) |
| name | text | NOT NULL (**etiqueta corta de UI**, E6) |
| statement | text | **NOT NULL** (**E6** — enunciado expandido 2–4 oraciones; **es lo que se embedea**) |
| criteria | jsonb | NULL (**E6** — rúbrica `[{key,text,weight}]`, generada en `infer_syllabus`) |
| status | atom_status | NOT NULL default 'absent' (**caché** del último `match_result`) |
| coverage | numeric(5,2) | NULL (0–100; **NULL si status != present**, P5; **caché** del último `match_result`) |
| content_hash | text | NULL (**E6** — sobre `name`+`statement`+`criteria`, §8) |
| embedding | vector(1024) | NULL (del **`statement`**, para matching contra chunks) |
| embedding_model | text | NULL |
| embedding_version | text | NULL |
| processing_status | processing_status | NOT NULL default 'pending' |
| created_at / updated_at | timestamptz | NOT NULL |

Constraints:
- check: `coverage is null or (coverage between 0 and 100)`.
- check: `status = 'present' or coverage is null`.
> **E6 (Rev 3):** el par `name`/`statement` separa **etiqueta corta** (UI) de **enunciado embebible**. `status`
> y `coverage` son **cachés** del último `match_result` (§5.2) — la verdad histórica de cada medición vive en
> `match_result`, igual que `user_plan` cachea el ledger. `inferred_by` **no se almacena**: se deriva de si
> existen filas en `atom_source`. **Sin múltiple embedding por átomo**; un solo vector del `statement`.

### `match_result` [DERIVADO] — audit del juicio de coverage por medición (E6)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| atom_id | uuid | NOT NULL, FK→atom(id) |
| user_id | text | NOT NULL (tenant) |
| job_id | uuid | NULL, FK→job(id) (**E7a** — qué job produjo la medición) |
| phase | match_phase | NOT NULL default `'sync'` (**E7a** — `sync` \| `completion_final`) |
| status | atom_status | NOT NULL (resultado de esta medición) |
| coverage | numeric(5,2) | NULL (mismo invariante que `atom.coverage`) |
| judge_model | text | NOT NULL (modelo/juez usado) |
| judge_prompt_version | text | NOT NULL (versión del prompt/instrumento) |
| evidence_hash | text | NULL (**E9** — hash del top-k que produjo esta medición, §8) |
| criteria_results | jsonb | NULL (`[{key, score, note}]` por criterio de la rúbrica) |
| missing_aspects | jsonb | NULL (qué falta para completar) |
| matched_at | timestamptz | NOT NULL default now() |

> **Decisión del architect (difiere hacia lo "más limpio"):** tabla de audit en vez de `atom.coverage_detail
> jsonb`. El coverage se **re-mide** en cada re-sync / cambio de material (D5) ⇒ historial natural de mediciones.
> `atom.coverage`/`status` = caché del `match_result` más reciente. Registra **el instrumento** (`judge_model`,
> `judge_prompt_version`) para que una medición sea reproducible/comparable en el tiempo.
> **⚠ Prompt/juez y rúbrica: diseño del `ai-advisor` (A3/A4) antes de implementar.**

> **E7a (Rev 4) — `match_result` solo guarda mediciones canónicas.** Los juicios **intermedios** del loop de
> completado (ronda 1..N sobre un borrador) **NO se insertan acá**: viven en `agent_step`. Por eso `phase` tiene
> dos valores y no tres. El motivo es estructural, no de estilo: si los intermedios entraran, el caché
> `atom.coverage` (= "el último `match_result`") pasaría a depender de que **toda** query recuerde filtrar por
> `phase`, y una que se olvide publica el coverage de un borrador que quizá nunca se escribió. Excluyéndolos, el
> caché **no puede** corromperse.

> **E9 (Rev 4) — `evidence_hash` habilita el gate de evidencia.** El `coverage` de un átomo solo puede cambiar si
> cambió **su** evidencia. Antes de llamar al juez se corre el retrieval (SQL + pgvector, barato) y se hashea el
> top-k (§8); si el hash coincide con el de la última medición canónica ⇒ **no se llama al juez** y
> `atom.coverage`/`atom.status` quedan intactos. Nullable a propósito: `NULL` = "no comparable ⇒ medir", así que
> degrada al comportamiento actual y **nunca** a un skip incorrecto. Dos propiedades que importan: recorta el
> costo dominante del free tier (§12) y **estabiliza el coverage** — no se re-mide lo que no cambió, así que
> desaparece el flapping fantasma que erosiona la confianza del alumno.
> **⚠ Dentro del loop de completado el gate NUNCA skipea**: el borrador candidato es parte del input del juez, así
> que el hash difiere en cada ronda por definición. Implementarlo explícitamente así.

### `atom_source` [DERIVADO] — evidencia **CITADA por el juez** (E6, N:M)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| atom_id | uuid | NOT NULL, FK→atom(id) |
| match_result_id | uuid | NULL, FK→match_result(id) (medición que produjo la citación) |
| source_id | uuid | NULL, FK→source(id) |
| chunk_id | uuid | NULL, FK→chunk(id) |
| covered_criteria | jsonb | NULL (**E6** — qué criterios de la rúbrica cubre esta evidencia) |
| similarity_score | numeric(5,4) | NULL (**metadato de retrieval**, no el juicio) |
| created_at | timestamptz | NOT NULL default now() |

Constraints: `UNIQUE(atom_id, chunk_id, match_result_id)`.
> **E6 (Rev 3):** `atom_source` es **solo la evidencia que el juez CITÓ** para justificar el coverage (no el
> top-k crudo del retrieval). `similarity_score` queda como metadato del retrieval. La existencia de filas ⇒
> `inferred_by='syllabus&source'`. Explica **por qué** un átomo tiene su coverage (explicabilidad).

### `atom_change` [DERIVADO] — audit de completados
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| atom_id | uuid | NOT NULL, FK→atom(id) |
| user_id | uuid | NOT NULL (tenant) |
| job_id | uuid | NULL, FK→job(id) |
| content | text | NOT NULL (contenido generado — **markdown canónico**; la serialización a bloques Notion / Docs es determinística y ocurre en el writeback) |
| confidence | numeric(5,4) | NULL (score del verificador de fidelidad) |
| verification | jsonb | NULL (**E7b** — `{contradictions, citationPrecision}`: audita **por qué** un completado no se escribió) |
| credits_used | integer | NOT NULL default 0 |
| coverage_before | numeric(5,2) | NULL |
| coverage_after | numeric(5,2) | NULL |
| created_at | timestamptz | NOT NULL default now() |

### `atom_change_source` [DERIVADO] — qué sources se usaron (reemplaza `sources_used[]`)
| col | tipo | constraints |
|-----|------|-------------|
| atom_change_id | uuid | NOT NULL, FK→atom_change(id) |
| chunk_id | uuid | NOT NULL, FK→chunk(id) |
| | | PK (atom_change_id, chunk_id) |

---

## 6. Write-back al connector (DERIVADO) — **append batch por página (E5)** — anti-loop (D1, D5, P4)

> **E5 / revisión de D1 (Rev 3).** Verificado contra la API de Notion (`Notion-Version 2026-03-11`): **no
> existe** endpoint para reescribir el body de una página ni un batch block-update; la única primitiva batch es
> **`PATCH /v1/blocks/{page_id}/children`** (append de hasta **100** bloques en una llamada, con `position`).
> Por lo tanto **se revisa D1**: completar un átomo = **APPEND** de bloques (el conocimiento faltante), **no**
> rewrite del texto del alumno. Append es aditivo ⇒ no clobbea ediciones concurrentes y batchéa naturalmente.

### `writeback_operation` [DERIVADO] — **una fila por (página, flush)** (E5c)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_id | text | NOT NULL (tenant) |
| source_id | uuid | NOT NULL, FK→source(id) (**la página** destino) |
| external_target_id | text | NOT NULL (**= `source.external_id`** = page_id) |
| written_content_hash | text | NULL (**page-level**, del estado **post-escritura**, §8) |
| status | writeback_status | NOT NULL default 'pending' |
| idempotency_key | text | NOT NULL |
| error | text | NULL |
| attempted_at | timestamptz | NULL |
| applied_at | timestamptz | NULL |
| created_at | timestamptz | NOT NULL default now() |

Constraints: `UNIQUE(idempotency_key)`; index `(source_id, status)`.
> **E5c:** se **quitan** los FK singulares `atom_id`/`atom_change_id` — una operación agrupa **N** completados a
> la **misma página** en un solo append. La N:M con los completados vive en `writeback_operation_atom_change`.

### `writeback_operation_atom_change` [DERIVADO] — puente N `atom_change` ↔ 1 escritura (E5d)
| col | tipo | constraints |
|-----|------|-------------|
| writeback_operation_id | uuid | NOT NULL, FK→writeback_operation(id) |
| atom_change_id | uuid | NOT NULL, FK→atom_change(id) |
| | | PK (writeback_operation_id, atom_change_id) |

> `atom_change` sigue siendo **per-átomo** (audit del contenido generado, intacto). Un `atom_change` participa
> de exactamente una `writeback_operation` aplicada (`UNIQUE(atom_change_id)` recomendado para no escribir el
> mismo completado en dos flushes).

> **Regla anti-loop a nivel PÁGINA (P4/D5, revisada):** en cada re-sync, para cada `source` (página) se compara
> su `content_hash` **fresco** contra el `written_content_hash` de su última `writeback_operation` aplicada:
> si **==** ⇒ lo escribimos nosotros ⇒ **skip**; si **difiere** ⇒ lo tocó el alumno ⇒ re-medir coverage; si
> cayó bajo umbral ⇒ re-encolar completado. La comparación es **1:1 a nivel página** (mismo `normalize`, §8).
> **Idempotencia (E5e):** `idempotency_key` = hash(`source_id` + set **ordenado** de `atom_change_id` del flush).
> El flush es un **snapshot congelado** en la fila `pending`: un reintento reusa la misma fila (no re-escribe);
> un átomo que entra tarde **no** estaba en el set ⇒ entra al **próximo** flush (no se pierde). Como el append
> de Notion **no** es idempotente, se embebe un **marcador estable** (el `writeback_operation.id`) en el
> contenido escrito para poder **reconciliar** si un crash dejó duda de si ya se aplicó.

---

## 7. Jobs async (DERIVADO) — el faltante crítico (P7)

### `job` [DERIVADO]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_id | uuid | NOT NULL (tenant) |
| type | job_type | NOT NULL |
| status | job_status | NOT NULL default 'queued' |
| target_type | text | NOT NULL (p.ej. 'subject','unit','atom') |
| target_id | uuid | NOT NULL |
| attempts | integer | NOT NULL default 0 |
| max_attempts | integer | NOT NULL default 3 |
| idempotency_key | text | NOT NULL |
| payload | jsonb | NULL |
| error | text | NULL |
| queued_at | timestamptz | NOT NULL default now() |
| started_at | timestamptz | NULL |
| finished_at | timestamptz | NULL |

Constraints: `UNIQUE(idempotency_key)`; index `(status, type)`.
> Redis maneja la cola/locks; Postgres es la verdad durable para reintentos, idempotencia y UI de progreso.
> `processing_status` por entidad (subject/unit/atom) refleja el avance para la UI y fallos parciales.

---

## 8. Hashing determinístico (P9) — actualizado por E1/E5/E6

`normalize` = trim + colapso de whitespace + orden estable de props → mismo contenido, mismo hash.

- **`source.content_hash`** = `sha256(normalize(contenido_remoto_de_la_página))`. Es la unidad de re-sync
  (E1/E2: el hash vive en `source` = página, **ya no** en `unit`, que dejó de ser espejo).
- **`unit.content_hash` — ELIMINADO (E1).** `unit` es derivado del syllabus; no hay hash de "sources hijas".
- **`chunk.content_hash`** = `sha256(normalize(heading_path) + '\x1e' + content)` (**E6**). Incluir el
  `heading_path` es deliberado: si cambia el título/heading de la página, cambia el hash ⇒ se re-embedea (el
  contexto del chunk cambió). Evita re-embedar chunks intactos.
- **`atom.content_hash`** = `sha256(normalize(name) + '\x1e' + normalize(statement) + '\x1e' +
  canonical_json(criteria))` (**E6** — identidad/versión del átomo). *Refinamiento del architect:* el
  **re-embed** se dispara específicamente cuando cambia el **componente `statement`** (único insumo del
  embedding), comparando contra el statement embebido / `embedding_version` — no ante cualquier cambio del
  hash (p.ej. renombrar el `name` no re-embedea).
- **`writeback_operation.written_content_hash`** (**E5**) = mismo `normalize` que `source.content_hash`, pero
  calculado sobre el **estado post-escritura de la página** (a **nivel página**, no por átomo). Regla: computarlo
  **re-leyendo** el resultado del append (o su respuesta), para que compare **1:1** contra el `source.content_hash`
  que el re-sync obtiene al re-fetchear.
- **`writeback_operation.idempotency_key`** (**E5e**) = `sha256(source_id + '|' + join(',', sorted(atom_change_id
  del flush)))`. Congela el conjunto de completados de ese flush; reintento → misma key → no re-escribe.
- **`match_result.evidence_hash`** (**E9**) = `sha256(join('|', [ chunk_id + ':' + chunk.content_hash  por cada
  chunk del top-k, EN ORDEN de ranking ]))`. Es la identidad de la evidencia que produjo esa medición.
  *El `k` del retrieval entra implícitamente:* si se cambia `k`, todos los hashes cambian y se re-mide todo —
  comportamiento **correcto** (cambió el instrumento de retrieval), pero hay que saberlo: **bumpear `k` es un
  evento de re-baseline**, del mismo peso que bumpear `judge_prompt_version`. Definir junto con A1/A3
  (`ai-advisor`).

**Regla de re-sync (revisada, nivel PÁGINA):** si `source.content_hash` remoto **==** `written_content_hash`
de la última `writeback_operation` aplicada de esa página ⇒ fuimos nosotros ⇒ **skip**. Si difiere ⇒ lo tocó el
alumno ⇒ re-medir coverage (nuevo `match_result`); si cayó bajo umbral ⇒ re-encolar completado.

---

## 9. Multi-tenant (D4, P8)

`user_id` presente y desnormalizado en toda entidad consultada en caliente, incluida `chunk`. Toda query de
similitud filtra `where user_id = $tenant` **antes** del operador vectorial. Recomendación fuerte: habilitar
**RLS** por `user_id` como red de seguridad, además del filtro en la capa de aplicación.

---

## 10. Soft-delete (P10)

`deleted_at timestamptz null` en entidades **ESPEJO** (`subject`, `source`). *(E1/E3: `hierarchy_node` ya no
existe; `unit` es derivado del syllabus y se rehace, no se soft-deletea por sync.)* El sync marca `deleted_at`
cuando el objeto ya no existe remotamente; no se borra físico (conserva historial y coverage previo).
`user_connector.disconnected_at` marca desconexión con cascada lógica sobre sus subjects.

---

## Resumen de constraints clave

- `UNIQUE(user_connector_id, external_id)` en `subject`; `UNIQUE(subject_id, external_id)` en `source` →
  **sync idempotente** (E1/E2/E3: ya no hay `UNIQUE` sobre `hierarchy_node`).
- `UNIQUE(idempotency_key)` en `job`, `writeback_operation`, `credit_transaction` → **reintentos seguros**.
  `writeback_operation` es **por-página** (E5); su key = hash(`source_id` + set de `atom_change_id`).
- `atom.coverage`/`status` = **caché** del último `match_result` (E6); `coverage` NULL salvo `status='present'`.
- `coverage` de subject/unit **no se almacena** → derivado on-read.
- `atom.statement NOT NULL` (lo que se embedea); `atom.name` = etiqueta corta (E6).
- `chunk.embedding vector(1024)` + HNSW cosine + `embedding_model/version` → **migración sin corrupción**.
  Embedding sobre `heading_path`+`content`; **sin** múltiple embedding, dimensión 1024, HNSW (E6, confirmado).
- `source.subject_id NOT NULL`, `source.unit_id NULL` (post-match) (E2). `source` = **página** (E5a).
- **Umbral de completitud (D7):** constante global fija `COVERAGE_THRESHOLD = 95` en `packages/schemas`,
  **no** una columna. **NO se toca** (ver §11 — decisión de producto abierta).

---

## 11. ⚠ Decisión de producto ABIERTA — semántica del umbral D7 (NO resuelta)

> **Registrada, no decidida.** El `ai-advisor` señaló una tensión real que surge de E6: con una **rúbrica
> discreta** (~5 criterios, scoring típico `1 / 0.5 / 0`), el `coverage` resultante es **grueso** (escalonado),
> y en la práctica **umbral 95 ≡ exigir 100**: casi cualquier átomo **no-perfecto** cae bajo 95 y **dispara el
> completado**. Es decir, hoy el sistema significaría "completar **hasta la perfección**".

- **Esto puede ser deseado o no** — es una **llamada de producto del usuario**, no del architect.
- **`COVERAGE_THRESHOLD` NO se modifica** hasta que el usuario decida. La constante sigue en `95` (D7).
- **Opciones a considerar (cuando el usuario decida):**
  1. **Mantener 95** y **asumir la semántica** "completar hasta (casi) perfección" — quizá **renombrar** la
     semántica en UI/producto para que sea explícito.
  2. **Bajar el umbral** (~85) para tolerar átomos "suficientemente cubiertos" sin disparar completado.
  3. **Afinar la rúbrica** (scoring más granular / más criterios / pesos) para que `coverage` sea más continuo
     y el umbral 95 recupere sentido de gradiente. *(Trabajo de `ai-advisor`.)*
- **Sin acción hasta decisión del usuario.** Cuando decida, se ajusta la constante y/o la rúbrica en una
  enmienda posterior.

> **Nota Rev 4:** esta decisión **subió de prioridad**. Con el juez gratuito (E8), el `coverage` deja de ser un
> número interno y pasa a ser **la superficie de producto del free tier**. Un umbral que marca casi todo como
> incompleto le muestra al alumno una pared de rojo, y el número deja de orientar sobre qué arreglar primero.
> Ver [`03-pricing-and-plans.md`](./03-pricing-and-plans.md) §4.

---

## 12. Entitlement y gate de evidencia — invariantes (Rev 4)

> El **modelo** de planes y su justificación viven en [`03-pricing-and-plans.md`](./03-pricing-and-plans.md).
> Acá solo las invariantes que este schema debe garantizar.

**I1 — La entitlement se chequea UNA sola vez, y el `hold` es el recibo.** El chequeo de `plan.can_complete`
ocurre **antes** del `hold`, en la misma transacción que el `INSERT job` del `complete_atom`. **No** se re-chequea
en el `writeback`, aunque el `commit` cruce dos jobs: si el `hold` existe, la entitlement ya fue verificada, y
re-chequear al flush le tomaría los créditos a un alumno que downgradeó mid-flight sin entregarle nada. Un
downgrade **honra el trabajo en vuelo**.

**I2 — Errores distinguibles.** `plan.can_complete = false` ⇒ `plan_upgrade_required`. Créditos insuficientes con
`can_complete = true` ⇒ `insufficient_credits`. Nunca colapsarlos: son acciones distintas del usuario.

**I3 — El juez corre en todos los planes, con el MISMO instrumento.** `judge_model` y `judge_prompt_version` deben
ser idénticos en free y en pago. **No** degradar el modelo del juez por plan: mediciones de instrumentos distintos
no son comparables (es la razón por la que esas dos columnas existen), así que al upgradear el coverage cambiaría
**sin que cambie el contenido** — se ve amañado, y además la guardia anti-churn compara `coverage` a través de la
frontera de plan y podría disparar re-completados espurios. La diferenciación de plan va en **qué se puede hacer
con la medición**, nunca en la medición.

**I4 — El gate de evidencia (E9) aplica a todos los planes, y nunca dentro del loop.** Ver §5 `match_result`.
