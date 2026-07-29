# ally — Planning: modelo de datos e ingesta de conocimiento

> Estado: **propuesta, pendiente de aprobación** antes de implementar.
> Autor: software-architect. No contiene código de aplicación.
> Fecha: 2026-07-12.
> Documento hermano: [`01-data-model.md`](./01-data-model.md) (schema completo, DDL-ish + enums).

---

> ⚠ **Superseded por enmiendas Rev 3 (2026-07-14) — leer junto al changelog de [`01-data-model.md`](./01-data-model.md).**
> Este planning es de 2026-07-12. Partes fueron **revisadas** y quedan **desactualizadas** respecto del
> data-model Rev 3 (E1–E6). En particular, **no** tomar al pie de la letra:
> - **P3 (jerarquía → árbol de roles + strategy engine): RETIRADO (E3).** Ya no hay `hierarchy_node` ni
>   `node_role`. El descubrimiento de materias es determinístico (subject top-level = materia, E4); las notas
>   del alumno son **evidencia plana** (`source` bajo `subject`, E2). Los `unit` vienen del **syllabus** (E1).
> - **§6 flujos / §7 tareas** que mencionan `map_hierarchy`/`hierarchy_node`/`unit` como espejo del connector:
>   reemplazados por `discover_subjects` + espejo plano de `source`. Ver §2/§3 del data-model Rev 3.
> - **Write-back (§6 "Completar"):** es **APPEND batch por página** (E5), no rewrite in-place; anti-loop a nivel
>   página. Ver §6 del data-model Rev 3.
> - **D7 (umbral 95):** sigue en 95 pero hay una **decisión de producto ABIERTA** (§11 del data-model Rev 3).
>
> El resto del planning (D1–D6, embeddings en `chunk`, ledger de créditos, tenancy, jobs) sigue vigente.

---

> ⚠ **Segunda tanda de enmiendas — Rev 4 (2026-07-29).** La etapa LLM y el modelo de negocio ahora tienen
> documentos durables propios, y **reemplazan** lo que este planning dice sobre ellos:
> - **§6 "Completar" y §7 lane AI (A1–A4) → [`02-intelligence.md`](./02-intelligence.md).** El completado dejó de
>   ser un párrafo: es un pipeline con un loop, un juez que es instrumento único compartido con el re-sync, y un
>   verificador de fidelidad aparte. **No hay agentes**: son tres llamadas tipadas y una máquina de estados propia
>   (sin LangGraph ni Mastra).
> - **D3 (créditos) → [`03-pricing-and-plans.md`](./03-pricing-and-plans.md).** El ledger hold/commit/release sigue
>   vigente, pero ahora hay una **capacidad de plan** (`plan.can_complete`, E8): la **medición de coverage es
>   gratuita** y solo el **completado** se cobra. Eso mete costo LLM fuera de todo `hold`.
> - **D7 (umbral 95)** sigue abierta y **subió de prioridad**: con el juez gratuito, el coverage es la superficie
>   de producto del free tier.
> - Enmiendas de schema **E7a/E7b/E8/E9** aplicadas en [`01-data-model.md`](./01-data-model.md) (changelog Rev 4).

---

## 1. Contexto y objetivo

Un alumno conecta un connector (Notion o Google Drive). ally mapea la jerarquía de sus apuntes,
le muestra qué **materias (subjects)** encontró, el alumno elige cuáles importar. Por cada materia
se carga un **syllabus** (la verdad del programa), del que se infieren **unidades (units)** y, dentro
de ellas, **átomos** (unidad atómica de conocimiento). El alumno puede cargar material; al hacerlo se
generan **embeddings** y se re-evalúan los átomos. Para los átomos que existen, se mide **coverage**;
si un átomo queda por debajo del umbral (95%), un job lo completa y **escribe el resultado de vuelta
en el connector** editando el contenido original del alumno.

Objetivo de este documento: dejar el **modelo de datos corregido y completo** y el **diseño de flujo**
listos para que `backend-engineer` los implemente en pasos atómicos, con los puntos de AI/RAG marcados
para revisión previa del `ai-advisor`.

### Entorno AWS verificado (no asumido)

- Cuenta `445363793757`, región `us-east-1` (via AWS MCP, read-only).
- Bedrock disponible: **Titan Text Embeddings V2** (`amazon.titan-embed-text-v2:0`, dims configurables
  1024/512/256, normalizado) y **Nova Multimodal Embeddings**. **Cohere no está habilitado** en esta
  cuenta — no diseñar contra él sin pedir acceso.
- Decisión de embeddings aterrizada en esto: **Titan V2 @ 1024 dims** como default (ver §4 y ai-advisor).

---

## 2. Decisiones tomadas (respuestas del usuario, formalizadas)

| # | Tema | Decisión | Consecuencia de diseño |
|---|------|----------|------------------------|
| D1 | **Write-back** | Se **edita in-place** el contenido original del alumno. El código importa la page completa, la modifica in-memory y la re-escribe. | Necesitamos `written_content_hash` para distinguir "lo escribimos nosotros" de "lo tocó el alumno" y romper el loop de re-sync. Registro por operación en `writeback_operation`. |
| D2 | **Syllabus versionado** | El syllabus casi no cambia. Si cambia, **se rehace TODO desde cero** (units + átomos + coverage). No hay diff incremental. | `syllabus` versionado simple; al crear versión nueva se invalida el árbol derivado de esa materia y se re-encola el pipeline completo. Simplicidad > incrementalidad. |
| D3 | **Créditos** | Se descuentan **antes** (hold). Flujo de 3 estados: `available → held → committed` (on success) \| `released` (on failure). | Ledger append-only con transacciones de tipo `hold` / `commit` / `release`; `user_plan` guarda `available_credits`, `held_credits`, `used_credits` como cachés derivables del ledger. Idempotencia obligatoria. |
| D4 | **Multi-tenant** | Siempre **privado por-alumno**. Sin conocimiento compartido. | `user_id` (tenant) propagado y **desnormalizado hasta `chunk`** para filtrar antes de la búsqueda vectorial. RLS o filtro obligatorio. Sin infra de sharing. |
| D5 | **Conflicto de edición** | No importa la autoría. Importa el **coverage**. Si el alumno cambia lo que ally escribió y el coverage se mantiene/sube → OK; si baja → se re-dispara el completado. | No hay merge ni resolución por autor. El sync solo re-mide coverage. `written_content_hash` sirve para *detección de cambio*, no para "ganar". |
| D6 | **Provider de pago** | **Mercado Pago (API)**. | `invoice.provider_ref` = id de pago de Mercado Pago; el estado de `invoice` se actualiza vía **webhook** de MP (no polling). `plan.currency` deja de asumir USD (MP suele operar en ARS según la cuenta). Nueva tarea backend T11. |
| D7 | **Umbral de completitud** | **Fijo y global en 95%.** No configurable por materia/plan/usuario. | Constante única en `packages/schemas` (`COVERAGE_THRESHOLD = 95`), no una columna. Un átomo `present` con `coverage < 95` dispara el completado; a partir de 95 se considera cubierto. |

---

## 3. Modelo de datos — resumen y clasificación

El schema completo está en [`01-data-model.md`](./01-data-model.md). Regla transversal: cada entidad
es **espejo del connector** (refleja realidad externa; se sincroniza; nunca la "inventamos") o
**estado derivado** (lo calculamos nosotros; se puede reconstruir).

| Entidad | Clase | Rol |
|---------|-------|-----|
| `user`, `plan`, `user_plan`, `invoice`, `credit_transaction` | derivado (nuestro) | identidad y billing |
| `connector`, `user_connector` | espejo/config | credenciales y config del connector |
| `hierarchy_node` | **espejo** | árbol crudo del connector + rol semántico asignado por la strategy |
| `subject`, `unit`, `source`, `syllabus` | **espejo** | proyecciones sobre nodos; contenido canónico vive en el connector |
| `chunk` | derivado | fragmentos + embeddings (pgvector) |
| `atom` | derivado | conocimiento inferido del syllabus |
| `atom_source` | derivado | evidencia atom↔source/chunk (por qué tiene ese coverage) |
| `atom_change` | derivado (audit) | historial de completados |
| `writeback_operation` | derivado (audit) | qué escribimos al connector y su resultado |
| `job` | derivado | estado de pipelines async |

---

## 4. Cómo se resuelve cada problema señalado en la crítica

### P1 — Embeddings sin lugar → tabla `chunk`
`embeddings??` sale de `source` y `syllabus`. Los vectores viven en `chunk` (1 source/syllabus → N chunks,
1 vector por chunk). Columna `embedding vector(1024)`, más `content` (texto del chunk), `embedding_model`,
`embedding_version`, `content_hash`. Índice **HNSW** con `vector_cosine_ops` (Titan V2 normaliza).
El átomo también lleva su propio vector (`atom.embedding`) para el matching semántico contra chunks.
**→ Chunking, dimensión y estrategia de matching: revisión obligatoria del `ai-advisor` antes de construir.**

### P2 — "No persistimos units" pero tienen id/hash → separar espejo vs derivado
Sí persistimos un **espejo**. Toda entidad de connector lleva `external_id`, `external_parent_id`,
`content_hash`, `last_synced_at`, y **`UNIQUE(connector_id, external_id)`** para que el sync sea un
**upsert idempotente**, no un insert ciego. El contenido canónico sigue en el connector; nosotros
guardamos el índice + estado derivado.

### P3 — Jerarquía variable → árbol de nodos persistido
`connector_hierarchy` como string suelto no soporta el caso `subject→unit→author→notas`. Se reemplaza por
`hierarchy_node` (self-FK `parent_node_id`, `node_type`, `role ∈ {subject,unit,author,material,ignore}`,
`raw_metadata` JSONB). La **strategy** en código es un mapper `árbol crudo → roles`, y guardamos
`strategy_name` + `strategy_version` con los que se resolvió. `subject`/`unit`/`source` referencian su
`hierarchy_node_id`. El nivel intermedio `author` encaja como contenedor de material dentro de la unit.

### P4 — Write-back anti-loop → `written_content_hash`
Con D1 (edición in-place), cada `writeback_operation` guarda `written_content_hash` = hash de lo que
dejamos en el connector. Regla de sync: si `content_hash` remoto **==** `written_content_hash` → **fuimos
nosotros, NO re-procesar**. Si difiere → lo tocó el alumno → re-medir coverage (D5). Idempotencia por
`idempotency_key` para que los reintentos no dupliquen escrituras. Estados: `pending → applied | failed | reverted`.

### P5 — Coverage derivado
`coverage` se **almacena solo en `atom`** (ahí es un hecho medido). En `subject` y `unit` es **derivado
on-read** (vista/agregado desde atoms). Elimina el riesgo de inconsistencia entre tres niveles.
`coverage` es **NULL** cuando `atom.status != present` (0 ≠ "no aplica").

### P6 — Ledger de créditos con hold (D3)
`credit_transaction` append-only con `kind ∈ {topup, hold, commit, release, adjust}` y `idempotency_key`.
`user_plan.available/held/used_credits` son cachés recalculables. Flujo: antes del job → `hold`;
on success → `commit` (libera hold, suma a used); on failure → `release` (devuelve). Sin idempotency_key,
un reintento de job cobra dos veces.

### P7 — Jobs async (el faltante crítico)
Tabla `job` (`type`, `status ∈ {queued,running,succeeded,failed,cancelled}`, `target_type`, `target_id`,
`attempts`, `error`, `idempotency_key`, timestamps). Redis para la cola; **estado persistido en Postgres**
para durabilidad, reintentos y UI de progreso. Además `processing_status` por entidad (subject/unit/atom)
para que la UI sepa qué mostrar y para manejar fallos parciales.

### P8 — Multi-tenant (D4)
`user_id` desnormalizado hasta `chunk`. Toda query de RAG filtra por `user_id` **antes** de la similitud.
Recomendación: **RLS de Postgres** por `user_id`, o filtro obligatorio en cada query (decisión de
implementación del backend; RLS es la red de seguridad más robusta).

### P9 — Hashes determinísticos
Definición explícita del cómputo (ver `01-data-model.md` §Hashing):
- `source.content_hash` = hash del contenido normalizado remoto.
- `unit.content_hash` = hash determinístico de los `content_hash` ordenados de sus sources hijas.
- `atom.content_hash` = hash del contenido inferido/completado del átomo.
Sync: si cambió el hash de la unit → recorrer sources/átomos por su hash individual.

### P10 — Soft-deletes / desconexión
`deleted_at` (nullable) en entidades espejo. En cada sync, lo que desapareció remotamente se marca
`deleted_at` (no se borra físico) para conservar historial y coverage previo. Desconectar el connector
marca `user_connector.disconnected_at` y cascada lógica sobre sus subjects.

---

## 5. Enums (fuente única — irán a `packages/schemas` como Zod)

Definidos **una sola vez** y compartidos entre `api` y `web`:

- `connector_kind`: `notion` | `gdrive`
- `node_type`: `page` | `database` | `folder` | `file`
- `node_role`: `subject` | `unit` | `author` | `material` | `ignore`
- `atom_status`: `absent` | `mentioned` | `present`
- `processing_status`: `pending` | `mapping` | `inferring` | `embedding` | `matching` | `ready` | `error`
- `job_type`: `map_hierarchy` | `infer_syllabus` | `embed_sources` | `match_atoms` | `complete_atom` | `writeback` | `resync`
- `job_status`: `queued` | `running` | `succeeded` | `failed` | `cancelled`
- `credit_txn_kind`: `topup` | `hold` | `commit` | `release` | `adjust`
- `writeback_status`: `pending` | `applied` | `failed` | `reverted`
- `invoice_status`: `open` | `paid` | `failed` | `refunded`

> `atom.inferred_by` (`syllabus` vs `syllabus&source`) **no es enum**: se **deriva** de si el átomo tiene
> filas en `atom_source`. No se almacena como string.

---

## 6. Flujos clave (secuencia en prosa)

**Importación:** connector conectado → job `map_hierarchy` construye `hierarchy_node` vía strategy →
se muestran subjects candidatos → alumno selecciona → se materializan `subject`/`unit`/`source`.

**Syllabus → átomos:** subir syllabus → job `infer_syllabus` crea `unit`s y `atom`s (status inicial,
coverage NULL) → si hay material, job `embed_sources` genera `chunk`s → job `match_atoms` fija `status`
y, para `present`, calcula `coverage` y persiste evidencia en `atom_source`.

**Completar (dispara el usuario):** por cada átomo `present` con coverage < 95% → `hold` de créditos →
job `complete_atom` genera contenido → `atom_change` (audit) → job `writeback` edita in-place en el
connector, guarda `written_content_hash` → on success `commit` créditos; on failure `release`.

> ⚠ **Superseded — ver [`02-intelligence.md`](./02-intelligence.md).** Dos cosas están mal en ese párrafo:
> el writeback es **APPEND batch por página** (E5), no edición in-place; y "genera contenido" es en realidad un
> **loop** de hasta 3 rondas (generador ⇄ juez ∥ verificador) con gates de salida, abort por no-progreso y
> best-effort con piso. Además el `hold` ahora está **precedido por un chequeo de capacidad de plan** (E8).

**Re-sync:** compara `content_hash` remoto vs local y vs `written_content_hash`. Si == written → skip
(fuimos nosotros). Si difiere del local → re-medir coverage; si bajó del umbral → re-encola completado (D5).
Si cambió el syllabus → re-inferencia total de la materia (D2).

---

## 7. Breakdown de tareas por lane (alto nivel)

> Contratos = schemas Zod en `packages/schemas`. Test-first (`bun test`). Pasos atómicos (CLAUDE.md).

### Lane: shared (`packages/schemas`, `packages/db`)
- **T1** — Definir todos los **enums** (§5) como schemas Zod en `packages/schemas`. *AC:* importables por api y web; un solo lugar. Sin deps.
- **T2** — Migraciones SQL del schema base (entidades espejo + billing) con constraints/UNIQUE/FKs de `01-data-model.md`. *Dep:* T1.
- **T3** — Migración pgvector: extensión, tabla `chunk`, índice HNSW cosine. *Dep:* T2. **⚠ ai-advisor primero** (dimensión/índice).

### Lane: backend (`apps/api`, `packages/db`, `packages/connector-core`)
- **T4** — `hierarchy_node` + motor de **strategy** (mapper árbol→roles) con `strategy_version`. *AC:* soporta los 3 layouts del enunciado incl. `author`. *Dep:* T2.
- **T5** — Sync idempotente (upsert por `UNIQUE(connector_id, external_id)`) + cómputo determinístico de hashes (§P9) + soft-delete (§P10). *Dep:* T4.
- **T6** — Tabla `job` + orquestación async sobre Redis con estado en Postgres, reintentos e idempotencia. *AC:* reintento no duplica efectos. *Dep:* T2.
- **T7** — `processing_status` por entidad + manejo de fallos parciales. *Dep:* T6.
- **T8** — Ledger de créditos (hold/commit/release) + cachés en `user_plan` + chequeo de saldo previo. *AC:* reintento no doble-cobra; fallo devuelve. *Dep:* T2.
- **T9** — Write-back in-place: import page → edit in-memory → write → `writeback_operation` + `written_content_hash` + anti-loop en sync. *AC:* re-sync tras write-back propio NO re-procesa. *Dep:* T5, T6. **Alto riesgo — revisar diseño de idempotencia.**
- **T10** — Coverage derivado on-read (subject/unit) + `atom.coverage` almacenado. *Dep:* T2.
- **T11** — Integración **Mercado Pago** (D6): creación de pago/preferencia, endpoint de **webhook** que mapea eventos MP → `invoice_status` (approved→paid, rejected→failed, refunded→refunded, pending→open), y `credit_transaction kind='topup'` idempotente al confirmarse el pago. *AC:* webhook idempotente (un evento repetido no acredita dos veces). *Dep:* T8. **Verificar firma/secreto del webhook.** *Consultar docs vía Context7 antes de implementar.*

### Lane: AI (diseño por ai-advisor, implementación por backend)

> ⚠ **A4 está resuelta y detallada en [`02-intelligence.md`](./02-intelligence.md)** (pipeline, contratos Zod,
> reglas del loop, roles de modelo, evals, restricciones de plataforma). **A1 y A3 siguen abiertas** — y ojo: la
> `k` del retrieval entra en el `evidence_hash` del gate de evidencia (E9), así que fijarla es parte de A3.
> **A2 está cerrada:** Titan V2 @1024, HNSW cosine.
- **A1** — **Estrategia de chunking** (size+overlap vs structure-aware por headings). **ai-advisor decide antes de T3.**
- **A2** — **Dimensión y modelo de embedding** (Titan V2 @1024 default) + política de `embedding_version` y re-embed en migración de modelo. **ai-advisor.**
- **A3** — **Estrategia de matching** atom↔chunks (umbral de similitud, cómo se traduce a `status` y `coverage`, cómo se elige evidencia para `atom_source`). **ai-advisor.**
- **A4** — Prompt/pipeline de **inferencia de syllabus → units/atoms** y de **completado** de átomos, con evals. **ai-advisor.**

### Fuera de alcance (por ahora)
- Conocimiento compartido entre alumnos (D4).
- Diff incremental de syllabus (D2 = rehacer todo).
- Merge/resolución de conflictos por autoría (D5 = solo re-medir coverage).

---

## 8. Preguntas abiertas / supuestos

- **Pago:** ~~confirmar provider~~ → **resuelto (D6): Mercado Pago API.** `invoice.provider_ref` = id de pago MP; estado vía webhook. Pendiente menor de implementación: qué eventos de MP mapeamos a `invoice_status` (approved→paid, rejected→failed, refunded→refunded, pending→open).
- **Umbral 95%:** ~~confirmar si es configurable~~ → **resuelto (D7): fijo global, no configurable.** Constante en `packages/schemas`, no columna.
- **RLS vs filtro app** (D4/P8): recomiendo RLS; queda a criterio del backend en implementación.
- **Rate limits** de Notion/Drive: condicionan T6 (backoff, colas por-connector) — no es tabla pero sí restricción.

---

**Plan listo para aprobación.** Opción recomendada: schema con separación espejo/derivado, embeddings en
`chunk` (Titan V2 @1024, HNSW cosine), jerarquía como árbol de nodos, jobs async persistidos, ledger de
créditos con hold, write-back in-place con anti-loop por `written_content_hash`. Lanes: **shared**, **backend**,
**AI** (esta última bloquea T3 y las tareas de RAG hasta consulta con `ai-advisor`).
