# ally — Flujo agéntico de completado de átomos: **capa de orquestación**

> Estado: **PROPUESTA — PENDIENTE DE APROBACIÓN.** No implementar nada de esto hasta que el usuario apruebe.
> Autor: `software-architect`. **No contiene código de aplicación.**
> Fecha: 2026-07-29.
> Documentos hermanos: [`01-tasks.md`](./01-tasks.md) (desglose atómico) ·
> [`ai-advisory.md`](./ai-advisory.md) (diseño AI, por `ai-advisor`).
> Alcance: **decidir la capa de orquestación** (LangGraph JS vs Mastra vs propia) y el contrato del runner.
> **Fuera de alcance (lo cubre `ai-advisor`):** qué agentes, prompts, rúbrica de juicio, evals, elección de
> modelo. Este documento define **dónde corre** el flujo y **cómo se persiste**, no qué le decimos al modelo.
>
> **⚠ Reconciliado con `ai-advisory.md` (§6.1).** El advisory llegó durante este análisis y **cambia tres cosas**
> de mi diseño inicial: la forma del pipeline (6 tipos de step, no 4), el modelo de cobro (**precio fijo, sin
> prorrateo — cedo, el advisory tiene razón**) y dos enmiendas al data-model (E7a/E7b). Todo eso está integrado en
> §6.1 y en `01-tasks.md`. **La recomendación de orquestación no cambia.**

---

> ## ⚠ Superseded en parte por [`04-amendments.md`](./04-amendments.md) (2026-07-29, posterior)
>
> Enmiendas producidas **después** de este documento. **La recomendación de orquestación (propia, ni LangGraph ni
> Mastra) NO cambia** — lo que cambia es la forma del pipeline, el transporte y el modelo de planes. No implementar
> desde este doc sin leer §0 de las enmiendas. En concreto, **no** tomar al pie de la letra:
>
> - **§4.7 fila 6 y el diagrama del runner en §5 (`verify` post-loop): superseded por S1.** El verificador de
>   fidelidad corre **por ronda, en paralelo con el juez, dentro del loop** — no como pase final. Hasta N llamadas,
>   no 1.
> - **§6 D‑5 (provider): REABIERTA por S2.** Faltan dos opciones sin evaluar (el cliente *Mantle* de
>   `@anthropic-ai/bedrock-sdk`, que es el camino oficial, y Claude Platform on AWS), y falta el test de
>   compatibilidad con Bun que sí se corrió para las demás.
> - **Dimensionado del `hold` (§3.4 / §6 D‑4): queda corto por S1.** Asume 2 llamadas por ronda; ahora son 3.
> - **Modelo de cobro:** por decisión de producto (S4) el **juez es gratuito en el plan free** y solo el
>   completado se cobra ⇒ hay costo LLM fuera de todo `hold`. Nueva enmienda de schema **E8**.
>
> El resto de este documento —criterios 1–7, la evidencia empírica de §3, `agent_step`, `FOR UPDATE SKIP LOCKED`,
> los tripwires y el desglose de fases— sigue vigente.

---

## 0. Nota de método — qué verifiqué y qué no

**Verificado empíricamente en esta máquina (no asumido):**

| Hecho | Cómo | Resultado |
|---|---|---|
| Bun 1.3.14 / Node v24.18.0 | `bun --version` | ✅ |
| `@langchain/langgraph@1.4.8` corre en Bun, grafo con **loop** (`addConditionalEdges` gen⇄judge) | script real ejecutado con `bun run` | ✅ `{"n":3,...}` |
| LangGraph corre **sin checkpointer** | idem | ✅ |
| `interrupt()` (HITL) **exige** checkpointer | idem | ❌ `Error: No checkpointer set` |
| `PostgresSaver.setup()` crea tablas | contra Postgres local real (DB temporal `arch_probe`, borrada después) | Crea **4 tablas**: `checkpoints`, `checkpoint_blobs`, `checkpoint_writes`, `checkpoint_migrations` |
| El checkpointer usa **su propio pool** | introspección: `Object.keys(saver)` → `["serde","pool","options",…]` | ✅ pool `pg` propio, ajeno a Bun-SQL |
| `@mastra/core@1.54.0` corre en Bun, workflow con `.dountil(...)` | script real | ✅ `success {"n":3}` |
| Peso real de dependencias | `bun add` en sandboxes aislados, conteo de `package.json` | LangGraph+core+zod = **24** · `ai`+bedrock+zod = **25** · `@mastra/core`+`@mastra/pg`+zod = **255** |
| `drizzle-orm/bun-sql` soporta `db.transaction()` + `FOR UPDATE SKIP LOCKED` | contra Postgres real | ✅ (base del claim de jobs sin Redis) |
| `Bun.redis` / `Bun.RedisClient` existen nativos en 1.3.14 | `bun -e` | ✅ cliente Redis **sin dependencias** |
| OTel + Langfuse (`@langfuse/otel@5.9.1`) propagan contexto en Bun | script real con `InMemorySpanExporter` | ✅ `inner<-parented`, `outer<-root` |

**NO verificado en esta sesión — declarado explícitamente:**
- **Las herramientas AWS MCP (`mcp__awsmcp__*`) no están disponibles en esta sesión.** No pude re-verificar
  cuenta/región/Bedrock/costos hoy. Uso como insumo lo ya **verificado y documentado** en
  [`docs/architecture/00-planning.md` §"Entorno AWS verificado"](../../architecture/00-planning.md):
  cuenta `445363793757`, región `us-east-1`, **Titan Text Embeddings V2** disponible, **Cohere NO habilitado**.
  Ese dato es de 2026-07-12; **debe re-verificarse antes de T‑final** si alguna decisión de modelo se apoya en él.
- No hay infra AWS de compute inspeccionada (ECS/EC2/ASG). El repo **no tiene Dockerfile** todavía y `Deploy` sigue
  marcado *to define* en `CLAUDE.md`. Este diseño se hace **agnóstico de compute**, con la única exigencia de
  "un proceso worker de larga vida" (ver §7.4).

---

## 1. Problema y contexto

Hoy la etapa de completado está **especificada pero no construida**. Estado real del backend (verificado en código):

- `apps/api`: Hono v4 + Bun nativo (`export default { fetch, port }`). 8 archivos. Auth (better-auth) + `/me` + `/health`.
- `packages/db`: Drizzle 0.45.2 sobre **`drizzle-orm/bun-sql`** (driver **nativo de Bun**, `new SQL(url)`), 4 migraciones.
  Tablas existentes: auth (`user`/`session`/`account`/`verification`) + `connector`, `user_connector`, `subject`, `connector_secret`.
- **Tablas que existen sólo en papel:** `job`, `credit_transaction`, `atom`, `match_result`, `atom_source`,
  `atom_change`, `writeback_operation`, `unit`, `source`, `chunk`, `plan`/`user_plan`. Extensión `vector` **no creada**.
- **No existe ninguna cola, worker, cliente Redis ni job runner.** Grep repo-wide: cero. Redis corre en compose y **nadie lo usa**.
- `packages/intelligence`: scaffold vacío, con `@aws-sdk/client-bedrock-runtime` como única dep. Cero código.
- Zod **v4.4.3**, TypeScript **7.0.2**.

Lo que se pide: convertir el completado de átomos en un **flujo agéntico** de ~4–6 pasos con un **loop
generador ⇄ juez de completitud**, salida estructurada validable, y escritura final al connector.

### 1.1 El fork real no es el que se preguntó

La pregunta fue "¿LangGraph o Mastra?". Pero **el sustrato durable sobre el que cualquiera de los dos se
apoyaría no existe todavía**: la tarea `T6` del planning maestro (`job` + orquestación async) está **diferida**
y el pipeline de Notion la excluyó explícitamente de su slice. Entonces la decisión real es:

> **A)** construir el runner de jobs que la arquitectura ya especificó (T6) y poner ~200 líneas de loop encima, o
> **B)** delegar *también* la durabilidad al framework y aceptar dos sistemas de estado.

Y **B es estructuralmente inviable en este repo** por una razón técnica dura, no estética: ver §4.1.

---

## 2. Challenge / pushback (lo que está mal o incompleto en el pedido)

No soy neutral acá. Cuatro objeciones, en orden de importancia:

### 2.1 "~4–6 steps con un loop" **no justifica un framework de orquestación**. Y hay que decirlo.

Desarmado el flujo, lo que hay es:

```
retrieve(atom) → [ generate ⇄ judge ]×N → persist → enqueue(writeback)
```

Eso es **cuatro funciones puras y un `while` con guardas**. En TypeScript legible: ~150–250 líneas, un archivo
de runner + un archivo por step. El costo de reemplazar ese `while` es **24 paquetes** (LangGraph) o **255
paquetes** (Mastra) — medidos, no estimados. Contra el mandato explícito de `CLAUDE.md` ("no perder el control
del codebase", diffs revisables a ojo), esa ecuación no cierra hoy.

Esto **no** es una postura anti-framework. Es una lectura de tamaño. En §8 dejo escritos los **tripwires**
concretos que sí justificarían adoptar LangGraph, y el diseño se hace de modo que esa adopción sea barata.

### 2.2 La escritura al connector **no debe ser un step del grafo agéntico.**

El pedido dice "y escritura final al connector (Notion / Google Drive)" como último paso del flujo. Eso choca
con la enmienda **E5** ya aprobada del data-model:

- El writeback es **append batch por PÁGINA**, agrupando **N `atom_change` de átomos distintos** en una sola
  llamada `PATCH /v1/blocks/{page_id}/children` (≤100 bloques).
- Tiene su **propia** `idempotency_key` = `hash(source_id + set ordenado de atom_change_id)`, congelada en la fila `pending`.
- Tiene su propio rate limit de Notion (~3 rps + `Retry-After`) y su propia cadencia de reintento.

Si el writeback fuera el nodo final del grafo de **un** átomo, se pierde el batching por página, se rompe el
snapshot congelado de E5e, y cada átomo pega a Notion por separado. **Corrección:** el run agéntico termina en
`atom_change` + marcar la página como *dirty*; un job `writeback` **separado** hace el `GROUP BY source_id` y
flushea. El flujo agéntico es de 4 steps, no de 6, y el 5.º/6.º son otro job.

### 2.3 El loop tiene un problema de **economía**, no de orquestación — y depende de una decisión abierta.

El data-model §11 registra que **D7 sigue abierta**: con rúbrica discreta (~5 criterios, scoring 1/0.5/0),
umbral 95 ≡ **exigir ~100**. Consecuencia directa sobre este diseño: **el loop generador⇄juez va a correr hasta
`maxRounds` en casi todos los átomos**, porque casi ningún átomo no-perfecto va a cruzar 95. Eso multiplica el
costo por átomo por `maxRounds` y hace que el `hold` de créditos tenga que dimensionarse al peor caso.

Ningún framework arregla esto. **Es un blocker de producto para calibrar el hold y `maxRounds`.** Ver §9.

### 2.4 "Redis para la cola" (decisión heredada) es la fuente del problema de consistencia que se me pide resolver.

El planning maestro dice "Redis maneja la cola/locks; Postgres es la verdad durable". Con el driver actual
(**Bun-SQL**), un claim en Redis y un `hold` de créditos en Postgres **no pueden ser una sola transacción** —
es exactamente el mismo defecto que le achaco a los checkpointers de los frameworks. Propongo revisarlo: §5.2.

---

## 3. Research findings

### 3.1 LangGraph JS — `@langchain/langgraph@1.4.8`

- Peers: `@langchain/core@^1.1.48`, `zod ^3.25.32 || ^4.2.0` (✅ compatible con nuestro Zod 4.4.3). `engines.node >=18`.
- **Bun: funciona.** Verificado: grafo con `StateSchema` + `addConditionalEdges` en loop, con y sin checkpointer.
  El *runtime* de la librería es Bun-clean. Lo que **no** es Bun-clean es el tooling de plataforma (LangGraph
  Studio / `langgraphjs-api` CLI), donde hay reportes de fallo con Bun — irrelevante si sólo usamos la librería embebida.
- **Modelo de persistencia:** `BaseCheckpointSaver` opcional. `MemorySaver` (in-proc) o
  `@langchain/langgraph-checkpoint-postgres@1.0.4`. El `PostgresSaver` **depende de `pg` (node-postgres)** y
  **crea 4 tablas por `setup()`** (`checkpoints`, `checkpoint_blobs`, `checkpoint_writes`, `checkpoint_migrations`)
  con **su propia tabla de migraciones**.
- **Fault tolerance real y bueno:** `retryPolicy: { maxAttempts }`, `timeout: { idleTimeout }`, `errorHandler`,
  `cachePolicy` + `setNodeDefaults`. Es la parte más valiosa del framework para nosotros.
- **HITL:** `interrupt()` **requiere** checkpointer (verificado, error explícito).
- **Riesgo documentado en producción:** el replay desde checkpoint **re-ejecuta side effects** (escrituras, llamadas
  externas) salvo que los nodos sean idempotentes; y el checkpoint storage crece sin cota si no se poda. Fuentes:
  ["LangGraph Checkpointing Is Not Free: A Production Postmortem"](https://pub.towardsai.net/langgraph-checkpointing-is-not-free-a-production-postmortem-398bc86861f4),
  ["The Hidden Replay Risk in LangGraph"](https://medium.com/@mehul_parmar/the-hidden-replay-risk-in-langgraph-how-durable-execution-can-burn-you-1d966141e71a).
  Reviews independientes coinciden en que es **overkill para un loop único** y que rinde con branching real +
  gates humanos + persistencia larga ([Orange ITS](https://www.orange-its.ch/en/insights/langgraph-review)).
- **Bedrock:** vía `@langchain/aws@1.4.3` → arrastra `@aws-sdk/client-bedrock-runtime` + `client-bedrock-agent-runtime`
  + **`client-kendra`** (que no usamos) + `credential-provider-node`. O se evita: un nodo de LangGraph es una
  función común, así que se puede llamar al SDK que queramos adentro. Interop OK.

### 3.2 Mastra — `@mastra/core@1.54.0`

- `engines.node >= 22.13.0`. Peer `zod ^3.25 || ^4`.
- **Bun: funciona** (verificado: `createWorkflow(...).dountil(...)` corrió y devolvió `success`). Pero:
  - Mi primer intento falló porque la doc oficial (vía Context7) muestra `createRunAsync()` y la v1.54 real expone
    **`createRun()`**. **Drift doc↔API en la versión actual.** Con changelogs semanales y versión 1.54.x, la
    superficie se mueve rápido. Eso es un costo de mantenimiento real, no una anécdota.
  - Hay problemas reportados de **Mastra CLI/`mastra build` en monorepos con Bun** (resolución de workspace deps
    que cuelga, setup frágil): [issue #9993](https://github.com/mastra-ai/mastra/issues/9993),
    [Answer Overflow](https://www.answeroverflow.com/m/1457658590591451168). No usaríamos el CLI, pero la señal
    es que el runtime "primer ciudadano" de Mastra no es Bun.
- **Peso: 255 paquetes** para `@mastra/core` + `@mastra/pg`. Entre ellos, medidos en `node_modules`:
  **`express`**, `body-parser`, `cors`, `express-rate-limit`, **`@hono/node-server`**, `@modelcontextprotocol/sdk`,
  `@a2a-js/sdk`, **`@posthog/core`** (telemetría), `croner`, `execa`, `ws`, `ajv`, y **tres copias paralelas** de
  `@ai-sdk/provider` (v5/v6/v7) + tres de `@ai-sdk/provider-utils`.
  Es decir: adoptar Mastra mete **dos servidores HTTP más** (Express y `@hono/node-server`) en una app que ya
  tiene su propio Hono sobre `Bun.serve`, más un cliente de telemetría de terceros.
- **Persistencia:** obligatoria de hecho. Sin `storage` configurado imprime un warning explícito en cada arranque
  ("In-memory storage is not durable… not safe for production"). `@mastra/pg` usa **`pg`**, y el adapter
  "handles schema creation and updates automatically", creando `mastra_workflow_snapshot`, `mastra_evals`,
  `mastra_threads`, `mastra_messages`, `mastra_traces`, `mastra_scorers`, `mastra_resources` → **7 tablas auto-DDL**.
- **A favor:** trae `evals`/`scorers` y tracing de fábrica — exactamente lo que el `ai-advisor` va a necesitar.
  Es el argumento más fuerte de Mastra y hay que reconocerlo.

### 3.3 Vercel AI SDK — `ai@7.0.41` + `@ai-sdk/amazon-bedrock@5.0.35`

- `engines.node >= 22`; peer `zod ^3.25.76 || ^4.1.8` (✅).
- **25 paquetes** totales con zod. El provider de Bedrock usa **`aws4fetch`** (SigV4 sobre `fetch` puro) —
  sin `@smithy/node-http-handler`, sin `node-gyp`, sin nada nativo. **Es el provider AWS más Bun-friendly que hay.**
- `createAmazonBedrock({ region, credentialProvider: fromNodeProviderChain() })` → soporta instance profile /
  ECS role / IRSA sin credenciales en env. `@aws-sdk/credential-provider-node` **ya está en el lockfile**.
- `generateObject` + Zod: schema → structured output, con `NoObjectGeneratedError` tipado y patrón de *repair*.
- Telemetría: en v7 la API es `telemetry: { integrations: ... }` (ya **no** `experimental_telemetry`), OTel-nativa.

### 3.4 Cuarta opción — Vercel Workflow DevKit (`workflow@4.7.0`)

Durable execution portable, self-hostable con Postgres, y hay un ejemplo de adapter para Bun. **Pero:** está en
public beta, exige una **transformación en build-time** (`@workflow/typescript-plugin`, `@workflow/rollup`) para
las directivas `"use workflow"`, y **no tiene adapter para Hono** (sí next/nest/nitro/nuxt/sveltekit/astro).
Meter un paso de compilación con transform de directivas en una app que hoy corre `bun run --hot src/index.ts`
sin build alguno es el opuesto exacto de "diff revisable". **Descartada para este slice.** (Temporal / Step
Functions: descartadas por sobredimensión — un átomo tarda minutos, no días, y no hay saga distribuida.)

---

## 4. Análisis por los 8 criterios exigidos

### 4.1 Criterio 1 — Doble fuente de verdad de estado ⚠️ **eliminatorio de facto**

El hallazgo duro, y es de driver:

> `packages/db` corre **`drizzle-orm/bun-sql`** (`new SQL(url)` de Bun). El `PostgresSaver` de LangGraph y el
> `@mastra/pg` de Mastra corren **`pg` (node-postgres)**, cada uno con **su propio `Pool`** (verificado:
> `Object.keys(saver)` → `pool`). **Dos drivers, dos pools, dos conexiones ⇒ el avance del grafo y cualquier
> escritura de dominio están en transacciones distintas, por construcción.** No hay forma de unirlas.

Consecuencias concretas:

| | LangGraph + PostgresSaver | Mastra + @mastra/pg | Propia |
|---|---|---|---|
| Tablas de estado ajenas al dominio | **4** (`checkpoints`, `checkpoint_blobs`, `checkpoint_writes`, `checkpoint_migrations`) | **7** (`mastra_*`) | **0** |
| Sistema de migraciones | **2** (drizzle-kit + `checkpoint_migrations` auto) | **2** (drizzle-kit + auto-DDL) | **1** (drizzle-kit) |
| ¿Auto-DDL en runtime? | Sí (`setup()`) | Sí ("handles schema creation automatically") | No |
| Driver Postgres | **2** (`bun-sql` + `pg`) | **2** | **1** |

El punto de las migraciones no es cosmético: el pipeline de auth **codificó** la disciplina
`generate → review .sql → commit → migrate`, con **`push` PROHIBIDO** (D1 de `2026-07-13-auth-api`). Un
`checkpointer.setup()` es literalmente un `push` en runtime. **Adoptar cualquiera de los dos frameworks con su
storage viola una decisión ya aprobada del repo.** Y drizzle-kit vería esas tablas como drift (habría que
mantener un `tablesFilter` a mano, para siempre).

**¿Se puede impedir que el framework duplique el estado? Sí, de tres formas, todas con costo:**

1. **Sin checkpointer** (`compile()` pelado — verificado que funciona). El grafo queda **stateless**: la
   durabilidad la da el `job` de Postgres. **Costo:** se pierde `interrupt()`/HITL (verificado: error explícito),
   se pierde replay/time-travel, y se pierde la resumibilidad intra-run (un crash en la ronda 3 reinicia de 0 y
   **re-paga los LLM calls**). A esta altura LangGraph queda reducido a "un `while` con `retryPolicy`" — 24
   paquetes para eso.
2. **Estado del grafo como *cursor*, no como datos:** el `State` lleva sólo `{ atomId, jobId, round, coverage }`
   y cada nodo lee/escribe filas de dominio. El checkpointer entonces guarda punteros, no verdad. **Costo:** el
   checkpointer sigue siendo un segundo commit fuera de transacción; el sistema es correcto sólo si **todos** los
   nodos son idempotentes — o sea, hay que construir la idempotencia igual, y una vez construida el checkpointer
   ya no aporta nada.
3. **`BaseCheckpointSaver` propio sobre Bun-SQL.** Es la salida técnicamente limpia (una interfaz, no magia).
   **Costo:** implementar y testear serde de checkpoints + `getTuple`/`list`/`put`/`putWrites` para un formato
   genérico (canales/versiones) que **no** es nuestro dominio, sólo para poder usar el `while` del framework.
   Trabajo real, cero valor de producto.

**Conclusión del criterio 1: hay solución, y su costo es exactamente igual o mayor que no usar el framework.**

### 4.2 Criterio 2 — Transaccionalidad con el ledger de créditos (D3)

Lo que D3 exige: `hold` antes → `commit` on success | `release` on failure, ligados por `hold_group_id`, con
`UNIQUE(idempotency_key)`, y los cachés `user_plan.available/held/used` consistentes.

La invariante crítica: **`job.status` y el `credit_transaction` correspondiente tienen que moverse en la misma
transacción.** Si no, existe la ventana "job succeeded, créditos no commiteados" (regalamos trabajo) o "créditos
commiteados, job failed" (cobramos de más). Con un solo driver eso es una transacción de 3 sentencias.

| Opción | ¿`hold`/`commit` en la misma tx que el avance del flujo? |
|---|---|
| LangGraph + PostgresSaver | **No.** Pool distinto. El checkpoint de "nodo persist terminó" y el `commit` del ledger son dos commits. Hay que reconciliar. |
| Mastra + @mastra/pg | **No.** Idem, y el snapshot lo escribe el framework en momentos que no controlamos. |
| LangGraph sin checkpointer | **Sí**, porque el estado durable pasa a ser el `job` — pero entonces el framework no aporta durabilidad. |
| **Propia (Bun-SQL)** | **Sí.** Verificado: `db.transaction()` funciona sobre `drizzle-orm/bun-sql`. Un `UPDATE job` + `INSERT credit_transaction` + `UPDATE user_plan` en una tx. |

Diseño recomendado (detalle en §5.4): `hold_group_id = job.id`, `idempotency_key = 'hold:'+job.id` /
`'commit:'+job.id` / `'release:'+job.id`. **Hold al peor caso** (`maxRounds` × costo/ronda) en la misma tx que el
`INSERT job`; al terminar, `commit` del consumo **real** (leído del journal de steps) y `release` de la diferencia
— la invariante del ledger (`held = Σhold − Σ(commit+release)`) lo soporta sin cambios de schema.

### 4.3 Criterio 3 — Idempotencia y reintentos

Las claves ya diseñadas: `job.idempotency_key`, `credit_transaction.idempotency_key`,
`writeback_operation.idempotency_key` = `hash(source_id + set ordenado de atom_change_id)` (E5e), con snapshot
congelado y **marcador estable embebido en el contenido** (porque el append de Notion **no** es idempotente).

Cómo compone el retry de cada opción:

- **LangGraph `retryPolicy: { maxAttempts }`**: reintenta el nodo **in-process**. No conoce nuestras keys. Es
  complementario y **útil** (backoff de 429 de Bedrock), pero no resuelve el caso "el proceso murió".
- **Replay desde checkpoint**: **peligroso** acá. Si un crash ocurre después del `PATCH` a Notion pero antes del
  checkpoint, el replay re-ejecuta el append → **doble escritura**. Nuestra `UNIQUE(idempotency_key)` + el
  marcador estable lo previenen — **pero eso es nuestra idempotencia salvando al framework, no al revés.**
  Es el fallo documentado en los post-mortems citados.
- **`p-retry` de Mastra**: mismo análisis; además el snapshot lo escribe el framework, no nosotros.
- **Propia**: el reintento es "re-claim de la misma fila `job`" (`attempts++`, `max_attempts`). El paso ya
  ejecutado **no se re-ejecuta** porque está memoizado en el journal (§5.3). Doble-cobro imposible por
  `UNIQUE('commit:'+job.id)`. Doble-escritura imposible por la key de E5e.

**Veredicto: en las tres opciones la idempotencia real la aporta nuestro schema.** El framework añade una capa de
retry que es fácil de replicar (10 líneas de backoff exponencial + jitter) y una capa de replay que es un **riesgo neto**.

### 4.4 Criterio 4 — Compatibilidad con Bun (eliminatorio) → **ninguno queda eliminado**

Honestidad ante todo: **verifiqué que los dos corren en Bun 1.3.14.** No puedo usar Bun como criterio eliminatorio.

| | Runtime embebido en Bun | Tooling/CLI en Bun |
|---|---|---|
| LangGraph JS | ✅ verificado (loop + conditional edges + MemorySaver + PostgresSaver contra PG real) | ⚠️ Studio/`langgraphjs-api` con reportes de fallo — **no lo usaríamos** |
| Mastra | ✅ verificado (`.dountil` → `success`) | ❌ `mastra dev`/`build` con problemas reportados en monorepo Bun; trae `express` + `@hono/node-server` |
| AI SDK + Bedrock | ✅ `aws4fetch`, fetch puro, cero nativo — el mejor caso | n/a |

Matices que sí pesan: `engines.node >= 22.13.0` de Mastra (declarativo, no bloqueante en Bun) y el hecho de que
Mastra asume ser dueña del build/server, lo cual choca con `export default { fetch, port }` de Bun-nativo.

### 4.5 Criterio 5 — Bedrock como provider

Entorno (de docs, **no re-verificado hoy**): cuenta `445363793757`, `us-east-1`, Titan V2 para embeddings,
**Cohere no habilitado**.

| Opción | Integración Bedrock | Costo en dependencias |
|---|---|---|
| LangGraph | `@langchain/aws@1.4.3` → arrastra `client-bedrock-runtime` + `client-bedrock-agent-runtime` + **`client-kendra`** (inútil) + `credential-provider-node`. O se evita llamando al SDK directo dentro del nodo. | medio / evitable |
| Mastra | Model routing propio sobre `@ai-sdk/*`, con **3 versiones paralelas** del provider protocol en el árbol | alto |
| AI SDK | `@ai-sdk/amazon-bedrock` con **`aws4fetch`** (SigV4 sobre `fetch`) + `credentialProvider: fromNodeProviderChain()` | **bajo (25 pkgs total)** |
| Bedrock SDK directo | `@aws-sdk/client-bedrock-runtime` **ya instalado** en `packages/intelligence`; Converse API con `toolConfig` para forzar salida estructurada | **cero nuevas** |

Nota importante: el README de `packages/intelligence` dice explícitamente "Bedrock vía Converse/ConverseStream
nativo, **no** el Vercel AI SDK". Ese paquete tiene **cero líneas de código**, así que revisitarlo no cuesta
nada — pero es una decisión que hay que **tomar explícitamente** y coordinar con `ai-advisor`. Ver §6 D‑5.

### 4.6 Criterio 6 — Costo de control del codebase (contra el mandato de `CLAUDE.md`)

Medido, no opinado:

| | Paquetes nuevos | ¿Qué entra al árbol | Magia | Lock-in |
|---|---|---|---|---|
| **LangGraph** | **24** | `@langchain/core` (js-tiktoken, mustache, p-queue, **langsmith**), `@langchain/protocol`, `langgraph-sdk`, `@cfworker/json-schema` | media: el `State`/reducers y el scheduler de super-steps son opacos; el flujo se lee como grafo, no como secuencia | medio: los nodos son funciones puras → migrables; el `State`/checkpointer no |
| **Mastra** | **255** | **`express`**, `body-parser`, `cors`, `express-rate-limit`, **`@hono/node-server`**, `@modelcontextprotocol/sdk`, `@a2a-js/sdk`, **`@posthog/core`**, `croner`, `execa`, `ws`, `ajv`, ×3 `@ai-sdk/provider` | **alta**: el framework quiere ser dueño del server, del build, del storage y del observability | **alto**: `createStep`/`createWorkflow` + storage propietario |
| **Propia** | **0–25** (0 si Bedrock nativo; 25 si adoptamos AI SDK) | nada, o `ai`+`aws4fetch` | ninguna: `for`/`if`/`await` | ninguno |

`CLAUDE.md` dice, textual: *"El diff debe ser suficientemente chico como para leerlo y confirmarlo a ojo"* y
*"apps/api — control máximo… la parte que más nos negamos a vibe-codear"*. **Meter Express y un servidor HTTP
paralelo (Mastra) en `apps/api` es incompatible con esa frase.** LangGraph es defendible en esta dimensión;
Mastra, en este repo y con este mandato, no.

### 4.7 Criterio 7 — ¿El tamaño del grafo justifica un framework? **No.**

El grafo, desarmado paso por paso (**ya con la forma final del `ai-advisory` §3**, que es más larga que mi
boceto inicial — 6 tipos de step, no 4):

| # | Step | Naturaleza | ¿Necesita el framework? |
|---|---|---|---|
| 1 | `retrieve` — top-k de `chunk` por `atom.embedding`, **filtrado por `user_id` antes del operador vectorial** | SQL + pgvector, determinístico | no |
| 2 | `judge` (ronda 0 = baseline) — `coverage_before` + `missing_aspects`. Si ya ≥ umbral ⇒ `release` y salir | 1 LLM call | no |
| 3 | `generate` — borrador markdown que ataca los `missing_aspects` | 1 LLM call | no |
| 4 | `judge` (ronda N) — **el MISMO instrumento** que `match_atoms`, sobre evidencia + borrador chunkeado | 1 LLM call | no |
| 5 | `decide` — `coverage ≥ umbral` \| `round == 3` \| sin progreso \| `missing_aspects` repetidos ⇒ salir; si no, volver a 3 | `if` | **no** |
| 6 | `verify` — consistencia + precisión de citación ⇒ `confidence`. Bajo el piso ⇒ `release`, **no** se escribe · **⚠ superseded por S1 de [`04-amendments.md`](./04-amendments.md): corre POR RONDA, en paralelo con el juez, dentro del loop — no post-loop** | ~~1 LLM call~~ **hasta N** | no |
| 7 | `persist` — `match_result` + `atom_change` + cachés de `atom` + página *dirty*, en **una** tx | SQL transaccional | no (y el framework **estorba**: §4.2) |
| — | `writeback` | **otro job**, batch por página, serializador **determinístico** mdast→bloques (§2.2) | no |

Honestidad sobre el tamaño: el flujo creció respecto de mi boceto (6 tipos de step en vez de 4). **El veredicto
no cambia, y el motivo es la forma, no el conteo:** sigue siendo una **cadena lineal con un solo ciclo**. No hay
fan-out paralelo con merge de estado, no hay routing dinámico entre agentes, no hay subgrafos, no hay tool-calling
abierto. Las primitivas de LangGraph que justificarían su peso (reducers de estado concurrente, `Send`/map-reduce,
subgraph composition, `interrupt` con time-travel) **siguen sin usarse ninguna**. Lo que aporta es `retryPolicy` +
`streamEvents`, y ninguna de las dos resuelve nuestro problema real (§4.8).

**Respuesta directa a la pregunta del usuario: ninguno de los dos. Todavía** — pero anotado que el flujo se movió
**hacia** el tripwire #1 de §8 (`> 8–10 steps`), no lejos de él. Revisar en el próximo slice.

### 4.8 Criterio 8 — Qué se pierde sin framework, y cómo se cubre cada pérdida por separado

| Pérdida | ¿Se pierde de verdad? | Cobertura sin adoptar el framework |
|---|---|---|
| **Tracing / observabilidad LLM** | Sí, es la pérdida real | **Langfuse vía OTel — verificado funcionando en Bun** (`@langfuse/otel@5.9.1` + `@opentelemetry/sdk-trace-node`, propagación padre→hijo correcta): **17 paquetes**, opt-in, exportador OTLP. Si adoptamos AI SDK, se engancha con `telemetry: { integrations }`. Y el `agent_step` journal (§5.3) ya da modelo/prompt_version/tokens/latencia/costo **en Postgres**, consultable por SQL. |
| **Human-in-the-loop** | **No.** Nuestro HITL no es "pausar el grafo": es "el alumno revisa el `atom_change` y aprueba el writeback" | Transición de estado en filas de dominio (`atom_change` → aprobado) + un job nuevo. Sobrevive deploys y reinicios; el `interrupt()` de LangGraph exige checkpointer justamente para lograr eso mismo, con peor granularidad. |
| **Streaming de progreso a la UI** | **No, y es un falso beneficio del framework** | `streamEvents`/`streamMode` de LangGraph streamea **in-process**. Nuestro run corre en un **worker**, no en el request del browser ⇒ hay un salto worker→api→browser sí o sí. Cobertura: `job.processing_status` + `agent_step` + SSE de Hono (o Redis pub/sub). El framework no acorta ese salto. |
| **Replay / time travel** | Parcialmente | Re-encolar el `job` con el mismo `payload`: los steps determinísticos se re-derivan y los memoizados se reusan del journal. Además `match_result` (con `judge_model`/`judge_prompt_version`) y `atom_change` ya son un audit **de dominio**, que es lo que el producto necesita para explicabilidad — más útil que "rewind a super-step 3". |
| **Evals / scorers de fábrica** (Mastra) | Sí | Es el argumento más fuerte de Mastra y lo reconozco. Pero el `agent_step` journal es *literalmente el dataset de evals* (input_hash → output → score del juez), y `ai-advisor` va a querer correr evals **offline** sobre él, no dentro del runtime de producción. |
| **`retryPolicy` declarativo** | Marginal | Backoff exponencial + jitter + respeto de `Retry-After`: ~15 líneas, y ya lo necesitamos igual para el rate limit de Notion (~3 rps). |

---

## 5. Arquitectura recomendada — **Opción (c): orquestación propia sobre el `job` de Postgres**

### 5.1 Resumen de la decisión

> **Se recomienda NO adoptar LangGraph ni Mastra en este slice.** Construir el `job` runner que la arquitectura
> ya especificó (T6, hoy diferido) y expresar el flujo agéntico como **funciones puras + un `while` con guardas**,
> con un **journal de steps memoizado** que hace de checkpointer *dentro de nuestro propio schema y nuestra propia
> transacción*. Adoptar `ai` + `@ai-sdk/amazon-bedrock` **sólo** para generación con salida estructurada Zod
> (decisión separada, §6 D‑5). Tracing con Langfuse/OTel como capa **opt-in e independiente**.

Esto resuelve los criterios 1, 2 y 3 **por construcción** (un driver, una transacción, un sistema de migraciones)
en vez de resolverlos peleándole a un framework.

### 5.2 Sustrato de cola — **challenge a "Redis para la cola"**

Propongo **Postgres `FOR UPDATE SKIP LOCKED` como mecanismo de claim** (verificado funcionando sobre
`drizzle-orm/bun-sql`), y **Redis relegado a lo que Postgres hace mal**:

| Función | Dónde | Por qué |
|---|---|---|
| Claim/lease del job, `attempts`, estado durable | **Postgres** (`job` + `SKIP LOCKED`) | Es lo único que permite `claim` + `hold` de créditos en **una** transacción (§4.2). Volumen: jobs de minutos, decenas por usuario — Postgres sobra con holgura. |
| Rate-limit por `user_connector` (Notion ~3 rps) | **Redis** (token bucket) | Contador compartido de alta frecuencia; en Postgres sería row contention. |
| Pub/sub de progreso → SSE | **Redis** | Fan-out worker→api sin polling. |
| Wake-up de baja latencia (opcional) | **Redis** | Evita el poll de 1s. Sin esto igual funciona (poll con backoff). |

**Cliente Redis: `Bun.redis` nativo (verificado presente en 1.3.14) ⇒ cero dependencias nuevas.** Sin BullMQ
(que además traería `ioredis` + su propio modelo de estado, reintroduciendo el problema del criterio 1).

Esto **no contradice** el planning maestro ("Redis maneja la cola/locks; Postgres es la verdad durable"): mantiene
Postgres como verdad durable y usa Redis donde aporta. Lo que cambia es **quién hace el claim**, y el motivo es
la transaccionalidad con el ledger. **Requiere aprobación del usuario como enmienda a P7.**

### 5.3 La pieza clave — `agent_step`: journal memoizado (nuestro checkpointer)

El corazón del diseño, y la respuesta al criterio 1:

> **No hay doble fuente de verdad porque el checkpoint ES el audit ES el dataset de evals.** Una tabla nueva,
> en nuestra migración, en nuestra transacción, con la idempotencia expresada con el idioma de hashing que el
> repo ya usa (§8 del data-model).

`agent_step` [DERIVADO] — una fila por (job, step, ronda):

| col | tipo | rol |
|---|---|---|
| `id` | uuid PK | |
| `job_id` | uuid FK→`job` | el run |
| `user_id` | text FK→`user` | tenant (D4) |
| `step_name` | text | `retrieve` \| `generate` \| `judge` \| `persist` |
| `round` | int | 0 para steps de una sola vez; 1..N en el loop |
| `input_hash` | text | `sha256(normalize(input canónico del step))` — §8 del data-model |
| `output` | jsonb | salida **ya validada por Zod** |
| `status` | text | `succeeded` \| `failed` |
| `model` / `prompt_version` | text | instrumento (mismo criterio que `match_result`) |
| `input_tokens` / `output_tokens` / `latency_ms` | int | costo real → base del `commit` de créditos |
| `error` | text | |
| `created_at` | timestamptz | |

Constraint central: **`UNIQUE(job_id, step_name, round, input_hash)`**.

Semántica de ejecución (un `while`, no un scheduler):
1. Antes de ejecutar un step, buscar la fila `(job_id, step_name, round, input_hash)`.
2. Si existe y `status='succeeded'` ⇒ **no se re-ejecuta**: se reusa `output`. Un reintento tras crash reanuda
   sin re-pagar los LLM calls de las rondas ya hechas. *(Esto es exactamente lo que compra el checkpointer de
   LangGraph, en 1 tabla y ~20 líneas, con nuestro driver.)*
3. Si no existe ⇒ ejecutar, validar con Zod, `INSERT` en la **misma tx** que cualquier efecto de dominio del step.
4. El `input_hash` hace que un cambio de contexto (nuevo material, nuevo `missing_aspects`) **invalide** el memo
   naturalmente — el mismo mecanismo que ya evita re-embedar chunks intactos.

### 5.4 Flujo y topología

```
                      ┌─────────────────────── apps/api (Hono, Bun.serve) ───────────────────────┐
  POST /api/atoms/:id/complete ──▶ requireAuth ──▶ TX{ INSERT job(queued, idem_key)              │
                                                       + INSERT credit_transaction(hold, N_max)  │
                                                       + UPDATE user_plan.held }                 │
  GET  /api/jobs/:id/stream (SSE) ◀── Redis pub/sub ◀──┐                                         │
                      └─────────────────────────────────┼───────────────────────────────────────┘
                                                        │
  ┌──────────────── apps/api/src/worker.ts (mismo Docker image, otro command) ────────────────┐
  │  loop: TX{ SELECT … FROM job WHERE status='queued' ORDER BY queued_at                     │
  │            FOR UPDATE SKIP LOCKED LIMIT 1;  UPDATE status='running', attempts++ }         │
  │                                                                                            │
  │  packages/jobs  ── runner: dispatch por job.type, lease/heartbeat, backoff+jitter,         │
  │                            memoización vía agent_step, publish de progreso a Redis         │
  │                                                                                            │
  │  packages/intelligence ── completeAtom(ctx): FUNCIONES PURAS (forma del advisory §3)        │
  │    retrieve ─▶ judge(round 0) ─▶ [ generate ⇄ judge ]×N ─▶ verify ─▶ persist                │
  │      │pgvector   │ baseline       │Bedrock   │MISMO juez     │conf.   │TX{ match_result      │
  │      │(chunk,    │ ≥umbral ⇒      │(Zod out) │que match_atoms│<piso ⇒ │  (phase=completion_  │
  │      │ tenant-   │ release+salir  │          │(identidad de  │release,│   final, job_id)     │
  │      │ filtered) │                │          │ código)       │NO write│ + atom_change        │
  │      │           │                └─ decide ──┘               │        │ + atom.* cache      │
  │      │           │                                                     │ + source dirty }    │
  │  decide: coverage≥umbral | round==AGENT_MAX_ROUNDS | sin progreso | missing_aspects repetidos │
  │                                                                                             │
  │  al cerrar el run: TX{ UPDATE job.status } — los créditos NO se commitean acá (D‑4):         │
  │     el hold sigue vivo y su hold_group_id viaja en el job.payload del writeback              │
  └─────────────────────────────────────────────────────────────────────────────────────────────┘
                                                        │
  ┌──────── job separado: type='writeback' (§2.2, E5) ───▼──────────────────────────────────┐
  │  GROUP BY source_id ⇒ writeback_operation(pending, idem_key=hash(source_id+Σatom_change))│
  │  ⇒ serializador DETERMINÍSTICO mdast→bloques (connector-core, sin LLM)                   │
  │  ⇒ PATCH /v1/blocks/{page_id}/children (≤100 bloques, marcador estable embebido)         │
  │  ⇒ re-leer página ⇒ written_content_hash ⇒ status='applied'                              │
  │  ⇒ TX{ commit(precio) × N hold_groups del flush + UPDATE user_plan }   ← acá se cobra     │
  └──────────────────────────────────────────────────────────────────────────────────────────┘
```

**Guardas del loop** (constantes en `packages/contracts`, junto a `COVERAGE_THRESHOLD`):
- `AGENT_MAX_ROUNDS` (**3**, coincide con el `max_iterations` del advisory) — cota dura.
- **Progreso monótono:** si `coverage(round N) ≤ coverage(round N−1)` ⇒ cortar.
- **`missing_aspects` estancados:** si el set de `criterionKey` faltantes se repite idéntico entre dos rondas ⇒
  cortar (el generador está atascado contra el mismo criterio).
- 2 fallos de validación Zod consecutivos en un step ⇒ `job` failed ⇒ `release`.
- **Best-effort:** si se sale sin alcanzar el umbral, se escribe igual **si** `coverage ≥ coverage_before + margen`
  **y** `confidence ≥ piso`; si no, `release` y el átomo queda marcado para revisión.
- **Guardia anti-churn de re-encolado** (§6.1): `complete_atom` se re-encola sólo si el coverage **cayó** respecto
  del `coverage_after` del último `atom_change`, o si no hay `atom_change` previo. Sin esto, un átomo best-effort
  se re-encola en cada edición del alumno, para siempre.
- **Sólo el juicio final escribe `match_result`** (`phase='completion_final'`). Los intermedios viven en
  `agent_step` ⇒ el caché `atom.coverage` no puede corromperse (§6.1, donde difiero de E7a).

### 5.5 Dónde vive en el monorepo

| Ruta | Qué | Estado |
|---|---|---|
| `packages/db` | migraciones de `job`, `credit_transaction`, `agent_step` (+ `atom`/`match_result`/`atom_change` cuando lleguen) | existe, se extiende |
| `packages/contracts` | schemas Zod de I/O de cada step + `AGENT_MAX_ROUNDS` + contratos de `job`/progreso para la UI | existe, se extiende |
| `packages/jobs` | **nuevo.** Runner genérico: claim `SKIP LOCKED`, lease/heartbeat, `attempts`/`max_attempts`, backoff+jitter, memo `agent_step`, dispatch por `job.type`. **Sin nada de AI.** | a crear |
| `packages/intelligence` | scaffold existente: steps puros + prompts + `AtomCompletionResult`. **Sin nada de jobs.** | existe (vacío) |
| `apps/api/src/routes/*` | endpoints de encolado + SSE de progreso | existe, se extiende |
| `apps/api/src/worker.ts` | **nuevo.** Entrypoint del worker: misma imagen Docker, otro command | a crear |

Sigue el mismo idioma que ya eligió el pipeline de Notion: `discoverSubjects` se escribió como **función pura**
precisamente para que un worker futuro la reusara. Acá se aplica igual — la lógica agéntica es pura y testeable
con `bun test` sin Bedrock ni Redis.

---

## 6. Decisiones (para aprobar o rechazar una por una)

| # | Decisión | Recomendación | Consecuencia si se rechaza |
|---|---|---|---|
| **D‑1** | Capa de orquestación | **Propia.** Ni LangGraph ni Mastra en este slice. | Si se elige LangGraph: obligatorio `compile()` **sin** checkpointer + `tablesFilter` en drizzle-kit; se acepta perder resumibilidad intra-run o escribir un `BaseCheckpointSaver` propio (§4.1). Mastra: **recomiendo rechazar** por §4.6 (Express + 255 pkgs en `apps/api`). |
| **D‑2** | Mecanismo de claim | **Postgres `FOR UPDATE SKIP LOCKED`** (verificado). Redis para rate-limit + pub/sub + wake-up, con `Bun.redis` (0 deps). | Enmienda a P7 del planning maestro. Si se rechaza: se acepta la ventana no-transaccional entre claim y ledger. |
| **D‑3** | Granularidad de durabilidad | **1 `job` = 1 run agéntico de 1 átomo**, con `agent_step` memoizado por `(step, round, input_hash)`. | Si se rechaza: 1 job por step ⇒ el `job` table se vuelve el motor del grafo, +latencia por hop, y sube la complejidad del runner. |
| **D‑4** ✏️ | Créditos — **REVISADA por `ai-advisory` §4** | **Precio fijo en créditos por átomo, SIN prorrateo.** `hold(precio)` en la misma tx que el `INSERT job`; `commit(precio)` cuando el **writeback queda `applied`**; `release(precio)` en cualquier aborto. `hold_group_id = job.id` del `complete_atom`, **propagado al `job.payload` del `writeback`**. | **Cedo ante el advisory: mi propuesta original (commit del consumo real + release de la diferencia) era over-engineering.** El crédito es una unidad de **producto**, no un passthrough de COGS; prorratear complica el ledger para nada y le quita previsibilidad al alumno. Los tokens de `agent_step` siguen usándose — pero **offline, para recalibrar el precio del crédito**, no por run. Consecuencia estructural nueva: el `commit` cruza **dos jobs** (`complete_atom` → `writeback`), así que el `hold_group_id` debe viajar en el payload y un flush de writeback commitea **N hold_groups** (uno por `atom_change`). |
| **D‑5** ⚠ **REABIERTA** — ver S2 de [`04-amendments.md`](./04-amendments.md): faltan el cliente *Mantle* de `@anthropic-ai/bedrock-sdk` (camino oficial, Messages API completa) y Claude Platform on AWS, más el test de Bun | Provider de generación | **Adoptar `ai@7` + `@ai-sdk/amazon-bedrock@5` para GENERACIÓN con `generateObject`+Zod** (25 pkgs, `aws4fetch`, cero nativo) y **mantener `@aws-sdk/client-bedrock-runtime` para EMBEDDINGS** (ya instalado). | **Contradice el README de `packages/intelligence`** ("no el Vercel AI SDK"). Ese paquete tiene **cero código**, así que el costo de revisitarlo es cero — pero **requiere sign-off de `ai-advisor`** y enmendar el README. Si se rechaza: Converse nativo con `toolConfig` para structured output + parse Zod a mano (~40–60 líneas propias, 0 deps nuevas). **Ambas son defendibles**; la del AI SDK compra `NoObjectGeneratedError`, repair y el hook de telemetría. **Requisito añadido por `ai-advisory` §6: la opción elegida DEBE soportar cache points explícitos (`cache_control`) — dentro de un loop de 3 rondas sobre el mismo prefijo es la diferencia entre ~$0.13 y ~$0.05 por átomo. No es una optimización posterior.** |
| **D‑6** | Observabilidad | **Etapa 1:** `agent_step` (SQL, 0 deps) + logs estructurados. **Etapa 2 (opt-in, cuando la iteración de prompts lo pida):** Langfuse vía OTel, **verificado en Bun**, 17 pkgs. | Nunca se adopta un framework "por el tracing". |
| **D‑7** | Writeback | **Job separado**, nunca un nodo del grafo (§2.2). El run agéntico termina marcando la página dirty. | Rechazarlo rompe el batching por página de E5 y el snapshot congelado de E5e. |
| **D‑8** | Puerta de salida | Steps como **funciones puras con estado explícito de entrada/salida**, para que convertirlos en nodos de LangGraph sea mecánico si se cruza un tripwire (§8). | — |

### 6.1 Reconciliación con `ai-advisory.md` — qué acepto, qué modifico, dónde difiero

El advisory se produjo en paralelo y **converge** en lo importante: `max_iterations = 3` (= mi
`AGENT_MAX_ROUNDS`), salida por progreso no monótono, hold→commit/release, retrieval y serializadores como
**código determinístico** (no agentes). Diferencias y resoluciones:

| Insumo del advisory | Resolución del architect |
|---|---|
| Pipeline de 6 tipos de step (agrega **`judge` baseline en ronda 0`** y un pase **`verify`** de fidelidad) | **ACEPTADO.** `AgentStepName` pasa a `retrieve \| generate \| judge \| verify \| persist`. El baseline **no** es un step nuevo: es `judge` con `round = 0` — el journal ya lo distingue por `(step_name, round)`. Impacto en §4.7: registrado, veredicto sin cambios. |
| **Precio fijo en créditos, sin prorrateo**; `commit` cuando el writeback queda `applied` | **ACEPTADO — cedo, tenía razón el advisory.** Ver D‑4 revisada. Añade un requisito que ninguno de los dos había visto: el `hold_group_id` **cruza dos jobs** ⇒ viaja en `job.payload` del `writeback`, y un flush commitea N hold_groups. |
| **Riesgo #1: churn infinito** si el juez del loop no es *idénticamente* el de `match_atoms` (loop dice "completo" → append → el alumno edita → re-sync re-mide con otro instrumento → re-encola → la página engorda sin límite) | **ACEPTADO como invariante de arquitectura, no como recomendación.** El retrieval y el juez se comparten **por identidad de código** (una función, dos llamadores), no por copia. Es criterio de aceptación en `01-tasks.md`, no una nota. |
| **Guardia anti-churn de re-encolado:** re-encolar `complete_atom` sólo si `coverage_actual < (coverage_after del último atom_change − ε)`, o si no hay `atom_change` previo | **ACEPTADO.** Es una query sobre `atom_change`, sin cambios de schema. Nota: **esto revisa D5** del planning maestro ("si el coverage baja → se re-dispara el completado"), que sin la guardia es un bucle de facturación. Requiere aprobación del usuario como enmienda a D5. |
| **Best-effort** en vez de fallo seco: escribir la mejor iteración si `coverage ≥ coverage_before + margen` **y** `confidence ≥ piso` | **ACEPTADO** (con el umbral/margen como parámetros de `ai-advisor`, no míos). Coherente con el hecho de que, con D7 sin resolver, el best-effort será el **camino típico**, no la excepción. |
| **E7a — `match_result.phase` + `match_result.job_id`** para que los juicios in-loop no corrompan el caché `atom.coverage` | **ACEPTO `job_id` y `phase`, pero DIFIERO en el uso — y termino resolviendo el problema por construcción.** Los juicios **intermedios NO escriben `match_result`**: su historia de convergencia ya vive en `agent_step` (una fila por juez por ronda, con el output validado en `jsonb`, más tokens y latencia). Sólo el juicio **final aceptado** escribe `match_result`. Así el caché **no puede** corromperse ni con un bug, en vez de depender de que toda query recuerde filtrar `phase`. `phase` (`sync` \| `completion_final`) igual se agrega: distinguir una medición de re-sync de una de completado tiene valor de audit propio. **Cero redundancia entre `agent_step` y `match_result`.** |
| **E7b — `atom_change.verification jsonb`** | **ACEPTADO.** Una columna nullable que explica auditablemente **por qué** un completado no se escribió es barata y es exactamente lo que hace debuggeable el piso de confianza. |
| `atom_change.content` = **markdown canónico**; serializadores `mdast → NotionBlock[]` puros en `connector-core` | **ACEPTADO**, y refuerza D‑7: el serializador corre **en el flush**, no en el run agéntico. Un serializador LLM rompería la idempotencia byte-a-byte de E5e — coincido íntegramente. |
| **Prompt caching manual** (`cache_control`) reduce el costo ~2–3× (el prefijo chunks+rúbrica+system es estable dentro del loop) | **ACEPTADO como criterio de D‑5.** Pasa a ser un requisito de la capa de provider: cualquiera de las dos opciones de D‑5 debe soportar cache points explícitos. No es una optimización posterior — dentro de un loop de 3 rondas sobre el mismo prefijo, es la diferencia entre $0.13 y $0.05 por átomo. |
| Modelos: Sonnet 5 (juez + generador, escalación a Opus 5), Haiku 4.5 (verificador) | **No es mi lane.** Sin objeción estructural. Nota operativa: **está sin verificar que los modelos Claude tengan model access en la cuenta `445363793757`** (ni el advisory ni yo tuvimos MCP de Bedrock). Es un trámite de consola, pero **bloquea Fase C**. |
| **No existe suite de evals** y este flujo es la razón para crearla | **ACEPTADO** como tarea del breakdown, en la lane de `ai-advisor`. Y encaja: `agent_step` **es** el dataset (input_hash → output → score), así que la suite consume una tabla que ya existe. |

---

## 7. Cross-cutting

### 7.1 Seguridad y secretos
Sin superficie nueva de secretos: Bedrock por **IAM role del compute** (`fromNodeProviderChain()` si se adopta el
AI SDK; default chain del SDK nativo si no) — **nunca** access keys en env en prod. El token de Notion sigue
detrás de `credentials_ref` → `connector_secret` (D‑B del pipeline de Notion), y el worker lo lee por el mismo
`SecretStore`, no por otro camino. Tenancy: `user_id` en `job` y en `agent_step`; **el retrieve de `chunk` filtra
por `user_id` ANTES del operador vectorial** (D4/P8) — un worker que corre "en nombre de" un usuario es
exactamente donde ese filtro se olvida, así que debe ser un test de aceptación, no una convención.
Riesgo específico del flujo agéntico: **el contenido del alumno entra al prompt**; el output del LLM se escribe a
Notion. Prompt injection desde las notas del alumno sólo puede afectar **su propio** workspace (tenant único),
pero el `judge` no debe aceptar instrucciones del contenido — mitigación de prompt, **lane de `ai-advisor`**.

### 7.2 Modos de falla y rollback
- **Crash del worker mid-run:** el lease expira ⇒ otro worker re-claima ⇒ el journal evita re-pagar los steps hechos.
- **`attempts == max_attempts`:** `job` failed ⇒ `release` total en la misma tx ⇒ `atom.processing_status='error'`.
- **Bedrock 429/throttling:** backoff+jitter dentro del step; si agota, el job vuelve a `queued` (no consume `attempt`
  si el error es retryable — decisión del runner, explícita en el contrato).
- **Notion 429:** es del job `writeback`, con token bucket en Redis + `Retry-After`.
- **Loop patológico:** cubierto por `AGENT_MAX_ROUNDS` + guarda de progreso monótono.
- **Rollback del slice:** migración inversa de `agent_step`/`job`; los steps son funciones puras ⇒ borrar el
  worker no rompe la API.

### 7.3 Costos
- **Infra: cercano a cero incremental.** No hay servicio nuevo (Postgres y Redis ya existen). El worker es el
  mismo Docker image con otro command ⇒ una task/proceso más. Nada de plataforma gestionada (LangGraph Platform,
  Mastra Cloud) — ninguna se propone.
- **Bedrock: el costo dominante, y hoy está indeterminado** porque depende de `AGENT_MAX_ROUNDS` × (generate+judge)
  × átomos por materia, y de la D7 abierta (§9). **No estimo un número**: con D7 sin resolver, cualquier cifra
  sería inventada. Lo que sí exige el diseño es que el costo sea **medible desde el día 1** — de ahí los
  `input_tokens`/`output_tokens` en `agent_step`, que además alimentan el `commit` real de créditos.
- **No pude re-verificar precios ni forecast** (sin AWS MCP en esta sesión).

### 7.4 Escala y límites
Cuello de botella real: **el rate limit de Notion (~3 rps por integración)**, no el LLM ni Postgres. Implica
paralelismo **por `user_connector`**, no global: N workers con claim `SKIP LOCKED` está bien, pero el writeback
necesita serialización por connector. `SKIP LOCKED` en Postgres escala sin problema al orden de miles de jobs/min,
muy por encima de lo que Notion permite. Si alguna vez el volumen exigiera más, la migración natural es
BullMQ/SQS **manteniendo `job` como verdad** — el runner está detrás de una interfaz para eso.

---

## 8. Tripwires — cuándo SÍ adoptar LangGraph (revisar en cada slice)

Que la respuesta hoy sea "ninguno" no la hace permanente. Adoptar LangGraph deja de ser sobredimensión si se
cumple **cualquiera** de estos, y el diseño (D‑8) está hecho para que la conversión sea mecánica:

1. **> 8–10 steps** o **> 2 loops anidados** en el mismo run.
2. **Fan-out paralelo con merge de estado** (p.ej. juzgar N criterios en paralelo y reducir), donde los reducers
   de `StateSchema` dejan de ser azúcar y pasan a ser lógica difícil de escribir a mano.
3. **Routing dinámico entre ≥3 agentes especializados** decidido por el modelo (no por un `switch`).
4. **Tool-calling abierto** con un catálogo de herramientas que crece, en vez de 2 LLM calls con schema fijo.
5. Necesidad de **HITL mid-run con time-travel** (rewind a un super-step arbitrario), no la aprobación de
   dominio de §4.8.

Si se cruza un tripwire: los steps ya son funciones puras `(state) => Partial<state>` ⇒ se envuelven en
`addNode()` sin reescribirse; el `job`/`agent_step` **se conserva** como verdad durable y el grafo se compila
**sin checkpointer** o con un saver propio sobre Bun-SQL.

---

## 9. Preguntas abiertas / supuestos (el usuario o el orquestador deben confirmar)

1. **⚠ BLOQUEANTE PARA CALIBRAR EL LOOP — D7 sigue abierta** (data-model §11). Con la rúbrica discreta, umbral 95
   ≡ exigir ~100 ⇒ **el loop correrá hasta `AGENT_MAX_ROUNDS` casi siempre**, y el `hold` debe dimensionarse al
   peor caso. Se puede implementar el runner sin resolverla, pero **no** se puede calibrar `AGENT_MAX_ROUNDS`
   ni el costo por átomo. Decisión de producto, no de arquitectura.
2. **D‑5 (AI SDK vs Converse nativo)** requiere sign-off de `ai-advisor`: contradice el README de
   `packages/intelligence`. Recomiendo AI SDK para generación; el paquete está vacío, el costo de cambiar es cero.
3. **D‑2 es una enmienda a P7** ("Redis para la cola"): ¿se acepta Postgres `SKIP LOCKED` como claim?
4. **Dependencia de tablas inexistentes.** Este flujo consume `atom`, `match_result`, `atom_change`, `chunk`,
   `unit`, `source`, `credit_transaction` — **ninguna existe todavía**, y `CREATE EXTENSION vector` no se corrió.
   El slice **no es autónomo**: hay un orden obligatorio (ver `01-tasks.md`). ¿Se hace todo en este slice o se
   corta en el runner genérico (`job` + `agent_step` + un job de prueba) y la parte agéntica va después?
   **Recomiendo cortar**: el runner es infraestructura revisable y testeable sin AI.
5. **Trabajo previo sin commitear.** T1–T4 del pipeline de Notion están aplicados a la DB local pero
   **sin commitear ni revisar** (`git status`). Debería pasar por `code-reviewer` y commitearse **antes** de abrir
   este slice, o el diff se vuelve ilegible — exactamente el fallo que `CLAUDE.md` intenta prevenir.
6. **Deploy sigue *to define*** y no hay Dockerfile. El diseño sólo exige "un proceso de larga vida"; si el target
   fuera Lambda/Fargate-por-request habría que revisarlo. **No pude inspeccionar AWS (sin MCP).**
7. **`AGENT_MAX_ROUNDS = 3`** — coincide con el `max_iterations` del `ai-advisory` §4 por razones independientes
   (yo por cota de costo, el advisory por retorno marginal de self-refine). Igual debe confirmarse con evals.
8. **⚠ Nueva, del advisory: E7a/E7b son enmiendas al data-model que requieren aprobación.** Acepto ambas con una
   divergencia sobre E7a (los juicios intermedios **no** escriben `match_result`; ver §6.1). Hay que reflejarlas en
   `docs/architecture/01-data-model.md` como Rev 4 **después** de que el usuario apruebe.
9. **⚠ Nueva: la guardia anti-churn de re-encolado revisa D5** del planning maestro ("si el coverage baja se
   re-dispara el completado"). Tal como está escrita D5, un átomo best-effort — que con D7 sin resolver será el
   caso **típico** — se re-encola en cada edición del alumno, cobrando créditos y **engordando la página vía append
   sin límite**. Requiere aprobación como enmienda a D5.
10. **⚠ Nueva, bloqueante para Fase C: no está verificado que los modelos Claude tengan *model access* concedido
   en la cuenta `445363793757`.** El snapshot verificado de 2026-07-12 sólo cubrió modelos de **embeddings**. Ni
   yo ni el `ai-advisor` tuvimos MCP de Bedrock hoy. Es un trámite de consola, no de diseño, pero **hay que
   correr `bedrock_list_foundation_models` + revisar los grants antes de empezar Fase C.**

---

**Plan listo para aprobación.** Recomendación única: **opción (c) — orquestación propia** (`job` de Postgres con
claim `SKIP LOCKED` + `agent_step` como journal memoizado + steps puros + `while` con guardas), **rechazando
LangGraph y Mastra por ahora** con tripwires escritos para revisitarlo, y adoptando el AI SDK **sólo** como
provider de generación estructurada. Lanes: **shared** (`packages/db`, `packages/contracts`), **backend**
(`packages/jobs`, `packages/intelligence`, `apps/api`), **AI** (gate de `ai-advisor` sobre D‑5 y sobre todo lo
que sea prompt/rúbrica/evals).
