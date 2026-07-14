# ally — Modelo de datos corregido (schema completo)

> Documento hermano de [`00-planning.md`](./00-planning.md). Notación DDL-ish (Postgres 16 + pgvector).
> No es una migración final: es el contrato de datos a implementar en pasos atómicos por `backend-engineer`.
> Convención: `snake_case`, PK `id uuid default gen_random_uuid()`, `created_at`/`updated_at timestamptz`.
> Leyenda de clase: **[ESPEJO]** = refleja el connector (se sincroniza) · **[DERIVADO]** = lo calculamos nosotros.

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

    user_connector ||--o{ hierarchy_node : mapea
    hierarchy_node ||--o{ hierarchy_node : "parent_node_id (árbol)"
    user_connector ||--o{ subject : contiene

    hierarchy_node ||--o| subject : proyecta
    hierarchy_node ||--o| unit : proyecta
    hierarchy_node ||--o| source : proyecta

    subject ||--o{ syllabus : "versiona (is_current)"
    subject ||--o{ unit : agrupa
    unit ||--o{ source : material

    subject ||--o{ chunk : "filtro tenant"
    unit ||--o{ chunk : desnorm
    source ||--o{ chunk : "chunkea (source_kind='source')"
    syllabus ||--o{ chunk : "chunkea (source_kind='syllabus')"

    unit ||--o{ atom : descompone
    atom ||--o{ atom_source : evidencia
    source ||--o{ atom_source : respalda
    chunk ||--o{ atom_source : respalda

    atom ||--o{ atom_change : "audit completados"
    job ||--o{ atom_change : produce
    atom_change ||--o{ atom_change_source : usa
    chunk ||--o{ atom_change_source : citado

    atom ||--o{ writeback_operation : "escribe in-place"
    atom_change ||--o{ writeback_operation : origina

    user {
        uuid id PK
        text email UK
    }
    plan {
        uuid id PK
        int max_credits
        int price_cents
        int version
        bool active
    }
    user_plan {
        uuid id PK
        uuid user_id FK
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
        uuid user_id FK
        uuid connector_id FK
        text credentials_ref
        text strategy_name
        text sync_cursor "delta token"
        ts disconnected_at "soft"
    }
    hierarchy_node {
        uuid id PK "M"
        uuid user_connector_id FK
        uuid parent_node_id FK "self, árbol"
        text external_id "UK(uc,ext_id)"
        enum node_type "page|database|folder|file"
        enum role "subject|unit|author|material|ignore"
        text content_hash
        ts deleted_at "soft"
    }
    subject {
        uuid id PK "M"
        uuid user_connector_id FK
        uuid hierarchy_node_id FK
        text external_id "UK(uc,ext_id)"
        text name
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
        uuid id PK "M"
        uuid subject_id FK
        uuid hierarchy_node_id FK
        text external_id "UK(subject,ext_id)"
        text content_hash "derivado de sources"
        enum processing_status
        ts deleted_at
    }
    source {
        uuid id PK "M"
        uuid unit_id FK
        uuid hierarchy_node_id FK
        text external_id "UK(unit,ext_id)"
        text content_hash
        text s3_key
        ts deleted_at
    }
    chunk {
        uuid id PK "D"
        uuid subject_id FK
        uuid unit_id FK
        uuid source_id FK "xor syllabus_id"
        uuid syllabus_id FK
        int chunk_index
        text content
        vector embedding "vector(1024) HNSW cosine"
        text embedding_model
        text embedding_version
        text content_hash
    }
    atom {
        uuid id PK "D"
        uuid unit_id FK
        text name
        enum status "absent|mentioned|present"
        numeric coverage "NULL salvo present"
        vector embedding "matching vs chunks"
        text content_hash
        enum processing_status
    }
    atom_source {
        uuid id PK "D, N:M"
        uuid atom_id FK
        uuid source_id FK
        uuid chunk_id FK "UK(atom,chunk)"
        numeric similarity_score
    }
    atom_change {
        uuid id PK "D"
        uuid atom_id FK
        uuid job_id FK
        text content
        numeric confidence
        int credits_used
        numeric coverage_before
        numeric coverage_after
    }
    atom_change_source {
        uuid atom_change_id PK "FK"
        uuid chunk_id PK "FK"
    }
    writeback_operation {
        uuid id PK "D"
        uuid atom_id FK
        uuid atom_change_id FK
        text external_target_id
        text written_content_hash "anti-loop"
        enum status "pending|applied|failed|reverted"
        text idempotency_key UK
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
create type node_type         as enum ('page','database','folder','file');
create type node_role         as enum ('subject','unit','author','material','ignore');
create type atom_status        as enum ('absent','mentioned','present');
create type processing_status  as enum ('pending','mapping','inferring','embedding','matching','ready','error');
create type job_type           as enum ('map_hierarchy','infer_syllabus','embed_sources','match_atoms','complete_atom','writeback','resync');
create type job_status         as enum ('queued','running','succeeded','failed','cancelled');
create type credit_txn_kind    as enum ('topup','hold','commit','release','adjust');
create type writeback_status   as enum ('pending','applied','failed','reverted');
create type invoice_status     as enum ('open','paid','failed','refunded');
```

> Estos enums son la **fuente única** y se replican como Zod en `packages/schemas`.

---

## 1. Identidad y billing (DERIVADO)

> **Enmienda 2026-07-13 (planning de auth API-side):** la tabla `user` **es la de better-auth**
> (ver `docs/pipelines/2026-07-13-auth-api/`). Su `id` es **`text`** (no `uuid`), autogenerado por
> better-auth. **Consecuencia:** **todas** las columnas `user_id` de este documento (en `user_plan`,
> `user_connector`, `hierarchy_node`, `subject`, `unit`, `source`, `chunk`, `atom`, `atom_change`,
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
| version | integer | NOT NULL default 1 |
| active | boolean | NOT NULL default true |

> `version`: al cambiar precio se crea fila nueva; los `user_plan` viejos apuntan a su versión contratada.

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

## 2. Connector y jerarquía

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
| user_id | uuid | NOT NULL, FK→user(id) |
| connector_id | uuid | NOT NULL, FK→connector(id) |
| credentials_ref | text | NOT NULL (puntero a secreto, NO el token en claro) |
| strategy_name | text | NULL (strategy que resolvió la jerarquía) |
| strategy_version | integer | NULL |
| sync_cursor | text | NULL (delta token: Drive changes / Notion last_edited) |
| last_synced_at | timestamptz | NULL |
| disconnected_at | timestamptz | NULL (soft-disconnect, P10) |
| created_at / updated_at | timestamptz | NOT NULL |

> El antiguo campo suelto `connector_hierarchy` **se elimina**; su rol lo cumple `hierarchy_node` + strategy.

### `hierarchy_node` [ESPEJO] — árbol crudo del connector (P3)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_id | uuid | NOT NULL, FK→user(id) (tenant) |
| user_connector_id | uuid | NOT NULL, FK→user_connector(id) |
| external_id | text | NOT NULL |
| external_parent_id | text | NULL |
| parent_node_id | uuid | NULL, FK→hierarchy_node(id) (árbol materializado) |
| node_type | node_type | NOT NULL |
| role | node_role | NOT NULL default 'ignore' |
| title | text | NULL |
| content_hash | text | NULL |
| raw_metadata | jsonb | NULL |
| last_synced_at | timestamptz | NULL |
| deleted_at | timestamptz | NULL (soft-delete, P10) |
| created_at / updated_at | timestamptz | NOT NULL |

Constraints:
- `UNIQUE(user_connector_id, external_id)` — upsert idempotente (P2).
- index en `(user_connector_id, parent_node_id)` para recorrer el árbol.

> El caso `subject→unit→author→notas` se representa con un nodo `role='author'` intermedio.

---

## 3. Materia, unidad, source, syllabus (ESPEJO)

### `subject` [ESPEJO]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| user_id | uuid | NOT NULL, FK→user(id) (tenant) |
| user_connector_id | uuid | NOT NULL, FK→user_connector(id) |
| hierarchy_node_id | uuid | NOT NULL, FK→hierarchy_node(id) |
| external_id | text | NOT NULL |
| name | text | NOT NULL |
| processing_status | processing_status | NOT NULL default 'pending' |
| last_synced_at | timestamptz | NULL |
| deleted_at | timestamptz | NULL |
| created_at / updated_at | timestamptz | NOT NULL |

Constraints: `UNIQUE(user_connector_id, external_id)`.
> Ownership por **una sola ruta**: subject → user_connector → user. `user_id` desnormalizado solo para filtro/tenant.
> **`coverage` NO se almacena aquí** — es derivado on-read desde atoms (P5).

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

### `unit` [ESPEJO]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| subject_id | uuid | NOT NULL, FK→subject(id) |
| user_id | uuid | NOT NULL (tenant) |
| hierarchy_node_id | uuid | NOT NULL, FK→hierarchy_node(id) |
| external_id | text | NOT NULL |
| name | text | NOT NULL |
| content_hash | text | NULL (derivado de sources hijas, ver §Hashing) |
| processing_status | processing_status | NOT NULL default 'pending' |
| last_synced_at | timestamptz | NULL |
| deleted_at | timestamptz | NULL |
| created_at / updated_at | timestamptz | NOT NULL |

Constraints: `UNIQUE(subject_id, external_id)`.
> `coverage` NO se almacena — derivado on-read (P5).

### `source` [ESPEJO] — material del alumno
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| unit_id | uuid | NOT NULL, FK→unit(id) |
| user_id | uuid | NOT NULL (tenant) |
| hierarchy_node_id | uuid | NOT NULL, FK→hierarchy_node(id) |
| external_id | text | NOT NULL |
| name | text | NOT NULL |
| content_hash | text | NULL |
| s3_bucket | text | NULL (si guardamos el binario) |
| s3_key | text | NULL |
| last_synced_at | timestamptz | NULL |
| deleted_at | timestamptz | NULL |
| created_at / updated_at | timestamptz | NOT NULL |

Constraints: `UNIQUE(unit_id, external_id)`.
> Sin embeddings aquí. Los vectores viven en `chunk`.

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
| content | text | NOT NULL (texto del chunk — necesario para el contexto RAG) |
| token_count | integer | NULL |
| content_hash | text | NOT NULL (no re-embedar si no cambió) |
| embedding | vector(1024) | NOT NULL (Titan V2 @1024) |
| embedding_model | text | NOT NULL |
| embedding_version | text | NOT NULL |
| created_at | timestamptz | NOT NULL default now() |

Constraints e índices:
- check: exactamente uno de `source_id`/`syllabus_id` no nulo, coherente con `source_kind`.
- `UNIQUE(source_kind, source_id, syllabus_id, chunk_index, embedding_version)`.
- `create index on chunk using hnsw (embedding vector_cosine_ops);`
- index compuesto `(user_id, unit_id)` para filtro pre-similitud.

> **⚠ ai-advisor decide antes de implementar:** dimensión (1024/512/256), estrategia de chunking,
> y política de `embedding_version` para migración de modelo sin corromper búsquedas.

---

## 5. Átomos (DERIVADO)

### `atom` [DERIVADO]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| unit_id | uuid | NOT NULL, FK→unit(id) |
| user_id | uuid | NOT NULL (tenant) |
| name | text | NOT NULL |
| status | atom_status | NOT NULL default 'absent' |
| coverage | numeric(5,2) | NULL (0–100; **NULL si status != present**, P5) |
| content_hash | text | NULL |
| embedding | vector(1024) | NULL (para matching contra chunks) |
| embedding_model | text | NULL |
| embedding_version | text | NULL |
| processing_status | processing_status | NOT NULL default 'pending' |
| created_at / updated_at | timestamptz | NOT NULL |

Constraints:
- check: `coverage is null or (coverage between 0 and 100)`.
- check: `status = 'present' or coverage is null`.
> `inferred_by` **no se almacena**: se deriva de si existen filas en `atom_source` (§5.1).

### `atom_source` [DERIVADO] — evidencia atom↔source/chunk (P1, N:M)
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| atom_id | uuid | NOT NULL, FK→atom(id) |
| source_id | uuid | NULL, FK→source(id) |
| chunk_id | uuid | NULL, FK→chunk(id) |
| similarity_score | numeric(5,4) | NULL |
| created_at | timestamptz | NOT NULL default now() |

Constraints: `UNIQUE(atom_id, chunk_id)`.
> Explica **por qué** un átomo tiene su coverage (explicabilidad). Su existencia ⇒ `inferred_by='syllabus&source'`.

### `atom_change` [DERIVADO] — audit de completados
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| atom_id | uuid | NOT NULL, FK→atom(id) |
| user_id | uuid | NOT NULL (tenant) |
| job_id | uuid | NULL, FK→job(id) |
| content | text | NOT NULL (contenido generado) |
| confidence | numeric(5,4) | NULL |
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

## 6. Write-back al connector (DERIVADO) — anti-loop (D1, D5, P4)

### `writeback_operation` [DERIVADO]
| col | tipo | constraints |
|-----|------|-------------|
| id | uuid | PK |
| atom_id | uuid | NOT NULL, FK→atom(id) |
| atom_change_id | uuid | NOT NULL, FK→atom_change(id) |
| user_id | uuid | NOT NULL (tenant) |
| external_target_id | text | NOT NULL (page/block editado in-place) |
| written_content_hash | text | NULL (hash de lo que dejamos en el connector) |
| status | writeback_status | NOT NULL default 'pending' |
| idempotency_key | text | NOT NULL |
| error | text | NULL |
| attempted_at | timestamptz | NULL |
| applied_at | timestamptz | NULL |
| created_at | timestamptz | NOT NULL default now() |

Constraints: `UNIQUE(idempotency_key)`.
> **Regla anti-loop (P4/D5):** en cada sync, si `content_hash` remoto == `written_content_hash` ⇒ lo escribimos
> nosotros ⇒ **skip**. Si difiere ⇒ lo tocó el alumno ⇒ re-medir coverage; si cayó bajo umbral ⇒ re-completar.
> No hay resolución por autoría: la verdad es el coverage medido.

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

## 8. Hashing determinístico (P9)

- **`source.content_hash`** = `sha256(normalize(contenido_remoto))`. `normalize` = trim + colapso de
  whitespace + orden estable de props → mismo contenido, mismo hash.
- **`unit.content_hash`** = `sha256(join('\n', sorted(source.content_hash for source in unit if deleted_at is null)))`.
  Cambia solo si cambió alguna source hija.
- **`atom.content_hash`** = `sha256(normalize(contenido_inferido_o_completado))`.
- **`chunk.content_hash`** = `sha256(content)` — evita re-embedar chunks intactos.
- **`writeback_operation.written_content_hash`** = mismo `normalize` que `source.content_hash`, calculado
  sobre lo que efectivamente dejamos en el connector, para que la comparación en sync sea 1:1.

**Regla de re-sync:** si `unit.content_hash` remoto ≠ local ⇒ recorrer sources/átomos por su hash individual;
saltar todo lo que coincida con `written_content_hash` (fuimos nosotros).

---

## 9. Multi-tenant (D4, P8)

`user_id` presente y desnormalizado en toda entidad consultada en caliente, incluida `chunk`. Toda query de
similitud filtra `where user_id = $tenant` **antes** del operador vectorial. Recomendación fuerte: habilitar
**RLS** por `user_id` como red de seguridad, además del filtro en la capa de aplicación.

---

## 10. Soft-delete (P10)

`deleted_at timestamptz null` en entidades **ESPEJO** (`hierarchy_node`, `subject`, `unit`, `source`).
El sync marca `deleted_at` cuando el objeto ya no existe remotamente; no se borra físico (conserva historial
y coverage previo). `user_connector.disconnected_at` marca desconexión con cascada lógica sobre sus subjects.

---

## Resumen de constraints clave

- `UNIQUE(connector_id/user_connector_id, external_id)` en toda entidad espejo → **sync idempotente**.
- `UNIQUE(idempotency_key)` en `job`, `writeback_operation`, `credit_transaction` → **reintentos seguros**.
- `atom.coverage` NULL salvo `status='present'` → 0 ≠ "no aplica".
- `coverage` de subject/unit **no se almacena** → derivado on-read.
- `chunk.embedding vector(1024)` + HNSW cosine + `embedding_model/version` → **migración sin corrupción**.
- **Umbral de completitud (D7):** constante global fija `COVERAGE_THRESHOLD = 95` en `packages/schemas`,
  **no** una columna. Un átomo `present` con `coverage < 95` dispara el completado; ≥ 95 se considera cubierto.
