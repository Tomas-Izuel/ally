# ally — Capa de inteligencia: completado de átomos

> **Contrato vigente** del subsistema LLM. Documento **durable**: se actualiza en su lugar, no se append-ea.
> Documentos hermanos: [`00-planning.md`](./00-planning.md) (planning maestro) ·
> [`01-data-model.md`](./01-data-model.md) (schema) · [`03-pricing-and-plans.md`](./03-pricing-and-plans.md).
> Origen y evidencia: [`docs/pipelines/2026-07-29-agentic-completion-flow/`](../pipelines/2026-07-29-agentic-completion-flow/)
> — ahí viven el registro de decisiones, los benchmarks medidos y el desglose de tareas. **Este doc es el qué; el
> pipeline es el por qué y con qué evidencia.**
>
> Estado: **diseño aprobado en lo estructural, no implementado.** `packages/intelligence` tiene cero código.
> Reemplaza el párrafo "Completar" de `00-planning.md` §6 y detalla las tareas A1–A4 de su §7.

---

## 1. No hay agentes. Hay tres llamadas tipadas y una máquina de estados.

Esta es la decisión conceptual de la que se derivan casi todas las demás, y conviene decirla sin rodeos porque el
flujo se pensó originalmente como "flujo agéntico":

**Ningún componente de este pipeline es un agente.** Un agente decide qué hacer después: elige tools, itera, y su
trayectoria varía entre corridas. Acá nada hace eso. Hay **tres llamadas LLM sin agencia** —juez, generador,
verificador— cada una con entrada fija y salida validada contra un schema de Zod, y **un loop que vive en nuestro
código**, no dentro de un modelo.

Consecuencias directas:

- **No se adopta framework de orquestación** (LangGraph, Mastra). No hay grafo de agentes que orquestar: hay una
  cadena lineal con un ciclo. La evidencia medida está en el pipeline (`00-architecture.md` §3–§4); el argumento
  eliminatorio fue de driver y transaccionalidad, no de gusto.
- **La durabilidad es nuestra:** tabla `job` + `agent_step` (journal memoizado) en Postgres, en nuestras
  migraciones y nuestras transacciones.
- **Todo lo determinístico se queda determinístico.** El retrieval es SQL + pgvector. La serialización
  markdown → bloques de Notion / `batchUpdate` de Docs son **funciones puras** en `packages/connector-core`, no
  llamadas a un modelo: son transformaciones de AST, y un LLM ahí rompería la idempotencia del writeback (ver §6).

---

## 2. El pipeline

```
job complete_atom (1 job = 1 run agéntico de 1 átomo)
│
├─ retrieve            top-k de chunk por atom.embedding, filtrado por user_id ANTES del operador vectorial
│                      └─ evidence_hash = sha256(top-k ordenado)   ← gate de §5
│
├─ judge (ronda 0)     baseline: coverage_before + missing_aspects
│                      si ya ≥ COVERAGE_THRESHOLD ⇒ release de créditos y salir
│
├─ LOOP (máx 3 rondas)
│  ├─ generate         borrador markdown que ataca los missing_aspects
│  ├─ judge ∥ verify   EN PARALELO, sobre el mismo borrador
│  │   ├─ judge        el MISMO instrumento que match_atoms ⇒ coverage + missing_aspects
│  │   └─ verify       consistencia + precisión de citación ⇒ confidence + contradictions
│  └─ decide           salir ⟺ (coverage ≥ umbral) ∧ consistente
│                      si no: ambos outputs entran al prompt de la ronda siguiente
│
└─ persist             en UNA tx: match_result (phase='completion_final') + atom_change
                       + cachés de atom + marcar la página dirty

job writeback (SEPARADO)  batch por página: GROUP BY source_id ⇒ append de ≤100 bloques
                          serialización determinística acá, no antes
```

**El writeback nunca es un nodo de este grafo.** Es otro job, porque agrupa **N** completados de la misma página
en una escritura y su `idempotency_key` congela ese conjunto. Meterlo dentro del run rompería el batching.

**El orden importa y una versión anterior lo tenía mal:** primero se genera el markdown canónico, después se
verifica, y **al final** se serializa por formato. Verificar antes de serializar garantiza que lo que se congela en
la `idempotency_key` es exactamente lo que se verificó. Y no existe un paso de "humanizado" posterior: el estilo
apunte-like es **condicionamiento del generador** (el retrieval ya le trae chunks de la página destino como
few-shot de la voz del alumno), no una etapa que reescribe lo ya verificado.

---

## 3. La invariante central: el juez es UN instrumento

`match_result` registra `judge_model` y `judge_prompt_version` porque **el coverage se compara en el tiempo**. De
ahí sale la regla más importante de todo este subsistema:

> **El juez del loop y el juez de `match_atoms` son el MISMO instrumento: mismo modelo, mismo prompt, misma
> versión, misma rúbrica, mismo retrieval (misma `k`, mismos filtros), compartiendo la misma función de código —
> no dos implementaciones que se parecen.**

Si divergen, el loop converge contra un target distinto al que dispara el re-completado en el re-sync, y el
sistema entra en **churn**: se escribe, el alumno edita, el juez canónico mide por debajo del umbral, se re-encola,
se vuelve a escribir. Y como el writeback es **append**, cada ciclo **engorda la página del alumno**.

Corolarios que no son obvios:

1. **El borrador candidato se trocea con la misma función de chunking (A1) que usará el re-sync.** Si no, la
   medición in-loop diverge de la canónica post-escritura y el churn vuelve por otra puerta.
2. **El instrumento es idéntico en todos los planes.** No se degrada el modelo del juez en el free tier — ver
   `01-data-model.md` §12 I3 y [`03-pricing-and-plans.md`](./03-pricing-and-plans.md) §3.
3. **Bumpear `judge_prompt_version`, `judge_model` o la `k` del retrieval es un evento de re-baseline.** Nunca
   comparar coverage entre versiones de instrumento. El schema registra las tres cosas — usarlas.

---

## 4. Por qué el verificador es una llamada aparte

Pregunta razonable: si el juez ya recibe el borrador cada ronda, ¿por qué no verifica fidelidad él mismo?

**Porque el score del juez es la función objetivo del loop.** El generador optimiza para subir coverage, y una
afirmación **inventada puntúa igual que una verdadera**: una frase plausible que ataca el criterio 3 marca el
criterio 3 como cubierto, sea cierta o no. La función de scoring del juez **premia** exactamente el modo de falla
que el verificador existe para atrapar. Fundirlos es pedirle a una llamada que maximice un score y se audite por
haberlo gameado. **El optimizador no puede ser el auditor de lo que optimiza.**

Dos razones más, cada una suficiente por sí sola:

- **El instrumento está compartido con el re-sync** (§3). Todo lo que se le agregue al juez aterriza también en
  `match_atoms`, donde no hay borrador y no hay pregunta de fidelidad que hacer.
- **Self-preference.** Juez y generador son de la misma familia de modelos; el verificador es de **modelo
  distinto** a propósito. Un tercero de la misma familia no es control independiente.

Y una razón mecánica: el juez **trocea** el borrador (corolario 1 de §3); el verificador lo lee **entero**, porque
una contradicción vive entre dos párrafos que pueden caer en chunks distintos.

### Qué verifica exactamente

**No es la faithfulness clásica de RAG.** "Todo claim respaldado por los chunks" no aplica: el completado existe
precisamente porque el contenido **falta** en los chunks. Lo que se verifica es:

1. **Consistencia** — que no contradiga los chunks ni el syllabus, y que respete notación y terminología del alumno.
2. **Precisión de citación** — que las `atom_change_source` respalden de verdad lo que dicen respaldar.
3. **Coherencia interna** de los claims nuevos, y que ataquen los `missing_aspects` declarados.

Salida → `atom_change.confidence` + `atom_change.verification` (E7b). Bajo el piso (~0.8): **no se escribe**, se
libera el hold, se marca para revisión.

---

## 5. Reglas del loop

| Regla | Valor / criterio |
|---|---|
| **Salida** | `coverage ≥ COVERAGE_THRESHOLD` **∧** `consistente` |
| **`AGENT_MAX_ROUNDS`** | **3** (1 generación inicial + 2 correcciones guiadas por `missing_aspects`) |
| **Abort por no-progreso** | `coverage(n) ≤ coverage(n−1)`, o `missing_aspects` idéntico entre rondas |
| **Abort por fidelidad** | el verificador rechaza **la misma afirmación dos rondas seguidas** ⇒ el generador no tiene grounding para ese claim y no lo va a conseguir insistiendo |
| **Coverage no medible** | si la fidelidad falla en una ronda, el `coverage` de esa ronda **no cuenta** como progreso (es coverage-de-una-mentira) y la ronda **no** consume el contador de estancamiento |
| **Persistencia intermedia** | `agent_step`. **Nunca** `match_result` (ver `01-data-model.md` §5 E7a) |
| **Créditos** | precio **fijo** por átomo, sin prorrateo. `hold` al peor caso antes del job; `commit` cuando el writeback queda `applied`; `release` en cualquier aborto |

**Best-effort con piso.** Si se agotan las rondas sin cruzar el umbral, se escribe la mejor iteración **solo si**
`coverage ≥ coverage_before + ~15 pts` **y** `confidence ≥ piso`. Queda visible en UI como "mejorado, incompleto".

**Guardia anti-churn obligatoria.** Un átomo best-effort queda bajo el umbral **para siempre**, así que D5 lo
re-encolaría eternamente. Regla: re-encolar solo si `coverage_actual < coverage_after del último atom_change − ε`
(algo se perdió) o si no hay `atom_change` previo. Query sobre tablas existentes, sin schema nuevo.

### Gate de evidencia (E9)

Antes de llamar al juez: correr el retrieval, hashear el top-k, comparar con el `evidence_hash` de la última
medición. Iguales ⇒ **no se llama al juez**. El `coverage` de un átomo solo puede cambiar si cambió **su**
evidencia; sin este gate, editar **una** página re-juzga **todos** los átomos de la materia.

Determinístico, sin trade-off de producto, y además **estabiliza el coverage** (no se re-mide lo que no cambió ⇒
desaparece el flapping fantasma). **Dentro del loop nunca skipea:** el borrador es parte del input, así que el hash
difiere en cada ronda por definición — implementarlo explícitamente así. Definición del hash en
`01-data-model.md` §8.

---

## 6. Lo que NO es un LLM

| Componente | Implementación | Por qué no un modelo |
|---|---|---|
| Retrieval | SQL + pgvector, `atom.embedding` como query vector, filtro de tenant **antes** de la similitud | sin agencia; sin rerank (Cohere no habilitado y no hace falta para matching estrecho) |
| Serializador markdown → bloques Notion | función pura sobre mdast (remark), en `packages/connector-core` | **rompería la idempotencia de E5**: `idempotency_key` congela el flush, así que un serializador no-determinístico emite bloques distintos en el retry y `written_content_hash` deja de comparar 1:1 contra el re-sync. Eso es corrupción del anti-loop, no ineficiencia. Y podría alterar hechos **después** de la verificación |
| Serializador markdown → Google Docs `batchUpdate` | ídem | ídem. Límites duros que un parser respeta y un modelo no garantiza: 100 bloques/append, `rich_text` ≤2000 chars |
| "Humanizado" | **no existe como etapa** | es condicionamiento de estilo del generador (§2) |
| Decisión de posición del append | `chunk.anchor_block_id` | metadato ya persistido |

**IR canónico:** `atom_change.content` es **markdown**; el IR es el mdast derivado. No inventar un JSON propio.

---

## 7. Roles de modelo

> Sujeto al gate del `ai-advisor` y a **verificar model access en la cuenta AWS** (ver §9).

| Rol | Criterio de elección |
|---|---|
| **Juez** | Reproducibilidad > capacidad bruta. Es el instrumento: su ruido se traduce en caídas de coverage fantasma que le cobran créditos al alumno. **Mismo modelo en todos los planes** (§3, corolario 2) |
| **Generador** | Capacidad; escalación a un tier superior **solo** para átomos que agotaron el loop |
| **Verificador** | **Modelo distinto al del generador**, deliberadamente, para mitigar self-preference. Puede ser un tier más barato |

**Embeddings: Titan V2 @1024, HNSW cosine** — decidido, sin cambios (`00-planning.md` A2). Vive en Bedrock.

---

## 8. Restricciones de plataforma (Claude / Bedrock)

> **Estas muerden cualquier tarea de LLM del repo, no solo este pipeline.** Verificadas contra la referencia de la
> API; ver `docs/pipelines/2026-07-29-agentic-completion-flow/04-amendments.md` S3 para el detalle.

| # | Restricción | Consecuencia |
|---|---|---|
| 1 | **`temperature` / `top_p` / `top_k` devuelven 400** en los modelos actuales (Opus 5, Sonnet 5, Fable 5, Opus 4.8/4.7) | El determinismo **no** se busca con `temperature: 0` — ese parámetro ya no existe. Se busca con `effort: "low"` + prompt ajustado, y la varianza residual es una **propiedad del instrumento que hay que medir**, no eliminar (§10, eval 1) |
| 2 | **Opus 5 piensa por default** (omitir `thinking` ⇒ adaptive) y **`max_tokens` cubre thinking + respuesta juntos** | Dimensionar `max_tokens` ajustado al JSON esperado **trunca la salida a mitad**. Desactivar thinking solo se acepta con `effort` ≤ `high` |
| 3 | **Mínimo cacheable por modelo, no monótono:** Opus 5 = 512 tokens, Sonnet 5 = 1024, **Haiku 4.5 = 4096** | Si el prefijo estable queda bajo el mínimo, **no cachea y no avisa** (`cache_creation_input_tokens: 0`). Verificar con `usage`, no asumir |
| 4 | **Bedrock no tiene automatic prompt caching** | Los `cache_control` se colocan **a mano**, siempre |
| 5 | **Structured outputs descarta constraints numéricos** (`minimum`/`maximum`); `enum`/`const` **sí** se enforcean | `coverage` 0–100 se valida client-side y un valor fuera de rango **consume un retry**. Usar `enum` donde el dominio sea discreto — el `score: 0 \| 0.5 \| 1` de la rúbrica sí queda enforceado |
| 6 | Un schema nuevo paga latencia de compilación la primera vez (cacheada 24 h) | Visible en la primera corrida de CI y tras cada bump de contrato. No es una regresión |

**Transporte — decisión ABIERTA.** El camino oficial para Bedrock es el cliente *Mantle*
(`@anthropic-ai/bedrock-sdk` → `AnthropicBedrockMantle`), que expone la Messages API completa: structured outputs
vía `output_config.format` + `zodOutputFormat`, `messages.parse()`, y `cache_control` explícito. Model IDs con
prefijo `anthropic.`. Alternativa a evaluar: **Claude Platform on AWS** (`@anthropic-ai/aws-sdk`), operado por
Anthropic con paridad de features y auth SigV4/IAM — tiene auto-caching, pero **Titan V2 se queda en Bedrock
igual** ⇒ dos clientes. **Falta el test de compatibilidad con Bun de ambos SDKs: es criterio eliminatorio y no se
corrió.** Detalle en el pipeline (`04-amendments.md` S2).

---

## 9. Contratos (Zod, en `packages/contracts`)

Structured outputs en las tres llamadas; validación en el borde; 1 retry. `judge_model` y `judge_prompt_version`
los **inyecta el código**, nunca el modelo.

| Schema | Forma | Destino |
|---|---|---|
| `JudgeResultSchema` | `{ status, coverage \| null, criteriaResults: [{key, score: 0\|0.5\|1, note?}], missingAspects: [{criterionKey, description}], citations: [{chunkId, coveredCriteria}] }` | `match_result` + filas `atom_source` (`similarity_score` viene del retrieval, no del LLM) |
| `CompletionDraftSchema` | `{ contentMarkdown, targetsMissingAspects: string[], citedChunkIds: uuid[] }` | `atom_change.content` + `atom_change_source` |
| `FidelityVerdictSchema` | `{ consistent, contradictions: [{claim, chunkId?, note}], citationPrecision, confidence }` | `atom_change.confidence` + `atom_change.verification` |

**Idéntico para el juez de `match_atoms` y el del loop** — es el mismo instrumento (§3).

---

## 10. Evals — se construyen con el flujo, no después

| # | Eval | Umbral | Por qué |
|---|---|---|---|
| 1 | **Reproducibilidad del juez** — N corridas del mismo par | acuerdo de `status` 100%; σ(coverage) ≤ 5 pts; kappa por criterio ≥ 0.8 | `match_result` se compara en el tiempo: juez ruidoso ⇒ caídas de coverage fantasma ⇒ créditos gastados de más y confianza perdida. **No se puede fijar con `temperature: 0`** (§8-1) |
| 2 | **Validez** — golden set humano (20–50 pares) | accuracy de `status` ≥ 90%; MAE de coverage ≤ 10 | ancla anti self-preference: juez y generador son la misma familia |
| 3 | **Fidelidad del generador** | contradicciones ≈ 0 (checker de modelo distinto); precisión de citación ≥ 0.9 | es lo que se escribe en los apuntes reales del alumno |
| 4 | **Economía del loop** (gate de CI) | iteraciones-hasta-salida, % best-effort, costo medio ≤ presupuesto | y es la evidencia que necesita la decisión D7 |
| 5 | **Retención post-writeback** — simular append → re-chunk (misma función A1) → re-match canónico | \|coverage_post_sync − coverage_final_loop\| ≤ 5 pts | test directo del riesgo de churn (§3) |
| 6 | **Round-trip de serializadores** | determinístico; hash estable e idempotente; 100 bloques; 2000 chars | sin LLM: son funciones puras (§6) |

La eval 1 es **bloqueante para el free tier**: un juez ruidoso hace que el alumno vea el coverage moverse sin
haber tocado nada, y eso es un bug de confianza visible, no un costo interno.

---

## 11. Abierto / bloqueante

1. **D7 — umbral de completitud.** Sigue en 95 y **no se toca** hasta decisión de producto. Con rúbrica discreta,
   95 ≡ exigir ~100 ⇒ el loop correrá a `AGENT_MAX_ROUNDS` casi siempre y el best-effort será el camino **típico**.
   Ver `01-data-model.md` §11 y `03-pricing-and-plans.md` §4.
2. **Transporte (§8)** — cliente Mantle vs Claude Platform on AWS; falta el test de Bun.
3. **Model access de Claude en la cuenta `445363793757`** — **sin verificar**. El snapshot de 2026-07-12 solo cubrió
   modelos de embeddings. **Bloquea la implementación** de todo este doc.
4. **A1 (chunking) y A3 (matching)** — pendientes del `ai-advisor`; la `k` del retrieval entra en `evidence_hash`
   (§5), así que fijarla es parte de esa decisión.
5. **Costos** — las estimaciones existentes no están verificadas (sin AWS MCP en la sesión de diseño) y la
   verificación per-ronda las subió ~40–50%. Re-dimensionar el `hold` **antes** de fijar el precio en créditos.
