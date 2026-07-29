# AI Advisory — Flujo agéntico de completado de átomos (`complete_atom`)

**Fecha:** 2026-07-29
**Solicitado por:** usuario (propuesta de convertir la etapa LLM de completado en flujo agéntico multi-agente).
**Alcance:** diseño AI del flujo (roles, orden, loop, contratos, modelos, evals). **NO** cubre framework de orquestación (LangGraph/Mastra/propio — lo evalúa `software-architect` en paralelo). Asesoría, sin código.
**Fuentes de verdad:** `docs/architecture/00-planning.md` (§6, §7 lane AI A1–A4), `docs/architecture/01-data-model.md` Rev 3 (E5, E6, §4–§8, §11), `docs/pipelines/2026-07-14-notion-connector/00-architecture.md` (§2, §10).
**Método:** precios y capacidades de modelos verificados contra la página de pricing de Bedrock (fetch 2026-07-29) y la referencia actual de modelos Claude. ⚠ El MCP de Bedrock no estuvo disponible en esta sesión: la disponibilidad de modelos en la cuenta `445363793757`/`us-east-1` se apoya en el snapshot verificado 2026-07-12 (que solo cubrió embeddings) — **verificar acceso a los modelos Claude en Bedrock (`bedrock_list_foundation_models` + model access grants) antes de implementar**. Cohere **no** habilitado (dato del planning, se respeta).

---

## 1. Contexto / problema

El usuario propone un flujo agéntico para el completado de átomos con 5 agentes LLM: (1) reviewer de completitud, (2) generador reiterativo con loop, (3+4) dos adaptadores de formato (Notion blocks / Google Docs), (5) humanizer. El flujo escribe en los apuntes reales del alumno (writeback append por página, E5), consume créditos con hold→commit/release (D3), y su condición de disparo/re-disparo es el `coverage` medido por el juez con rúbrica ya diseñado en E6 (`match_result` + `atom_source`), con la tensión abierta del umbral D7=95 (§11).

## 2. Veredicto sobre el set de agentes

**De 5 agentes LLM propuestos quedan 2 roles LLM + 1 pase de verificación. El resto es código determinístico o se pliega.**

| Propuesto | Veredicto | Qué es en realidad |
|---|---|---|
| Reviewer de completitud | **REDUNDANTE como agente nuevo — ES el juez E6.** Se reutiliza el MISMO instrumento | Rol LLM #1 (juez) |
| Generador con loop | **CORRECTO.** Único agente genuinamente nuevo | Rol LLM #2 |
| Adaptador Notion / Adaptador GDocs | **NO son agentes LLM.** Serializadores puros mdast→bloques | Código determinístico |
| Humanizer | **Se pliega al generador** (style conditioning). No sobrevive como etapa | — |
| *(faltante)* Verificador de fidelidad | **FALTA — agregarlo** | Pase LLM (plegable al juez) |
| *(consultado)* `infer_syllabus` (A4) | **Fuera de este flujo** (upstream, D2) | Job separado |
| *(consultado)* Retrieval | **Tool determinística**, no agente | SQL pgvector |

### 2.1 Reviewer de completitud ≡ juez E6 — y el riesgo de churn si no lo es

Confirmado: el "reviewer" es exactamente el instrumento de E6 — retrieval top-k sobre `chunk` + juez con la rúbrica `atom.criteria`, que produce `status`/`coverage`/`criteria_results`/`missing_aspects` (→ `match_result`) y citas (→ `atom_source`). Diseñar un segundo reviewer crea **dos instrumentos midiendo lo mismo**, y el sistema tiene un acople duro: el re-sync re-mide con el juez canónico y **re-encola el completado si coverage < umbral** (D5, §8 del data-model). Si el loop del generador converge contra un target distinto (otro prompt, otra rúbrica implícita, otro retrieval, otro modelo), el escenario es: loop dice "completo" → writeback → el alumno edita la página → re-sync re-mide con el instrumento canónico → coverage < 95 → re-encola `complete_atom` → **churn infinito**, quemando créditos y — porque el writeback es APPEND (E5) — **engordando la página del alumno sin límite** en cada ciclo. Este es el riesgo #1 del flujo.

**Regla no negociable:** la condición de salida del loop usa el MISMO instrumento — mismo `judge_model`, mismo `judge_prompt_version`, misma rúbrica, mismo retrieval (misma k, mismos filtros) — que `match_atoms`. Lo único nuevo es un slot de input adicional: el juez in-loop evalúa `evidencia (chunks) + borrador candidato`, simulando el estado post-writeback. Para que la simulación sea fiel, el borrador se trocea con **la misma función de chunking** que usará el re-sync (A1) antes de presentarse al juez.

Vector residual de churn: post-writeback, el contenido de ally se convierte en chunks ordinarios de la página; si el retrieval top-k no los recupera al re-medir, el coverage cae "solo". Probabilidad moderada (el contenido fue generado para matchear el statement ⇒ similitud alta), pero se controla con: k suficiente (10–12), y una **eval de retención** (§7.5) que simula append→re-chunk→re-match y exige `coverage_post_sync ≈ coverage_final_del_loop` dentro de tolerancia. Nota: por la regla anti-loop de página (E5), mientras el alumno NO edite, la página se skipea entera — la medición final del loop queda como caché de `atom.coverage` y no hay re-medición espuria. El riesgo solo se activa cuando el alumno edita.

### 2.2 Adaptadores de formato: serializadores puros, jamás LLM

Markdown/IR → bloques Notion y → `batchUpdate` de Google Docs son transformaciones **mecánicas de AST** (mdast vía remark/unified → JSON de bloques). Un LLM ahí es estrictamente peor en todo eje:

- **No-determinismo rompe la idempotencia de E5.** `writeback_operation.idempotency_key` congela el flush; un serializador LLM que re-corre en un retry puede emitir bloques distintos → el snapshot congelado deja de ser reproducible y `written_content_hash` deja de compararse 1:1.
- **Riesgo de alucinación en una transformación que no debe tocar contenido.** Un "formateador" LLM puede alterar hechos, notación o citas *después* de la verificación de fidelidad, invalidándola.
- **Costo por invocación por valor cero** y salida no verificable, contra un parser con tests de propiedad (límite 100 bloques/append, rich_text ≤2000 chars, degradación de ecuaciones en GDocs) que se testea con `bun test` y listo.

Los dos adaptadores viven como funciones puras en `packages/connector-core` (o el paquete de cada connector). La única decisión de diseño real es la **representación intermedia**: recomiendo que `atom_change.content` sea **markdown canónico** (auditable por humanos, diffeable) y que el IR sea el AST mdast derivado determinísticamente — no inventar un formato JSON propio. Las capacidades no soportadas por un connector (p.ej. ecuaciones KaTeX en Docs) se degradan por reglas fijas del serializador, no por juicio de un modelo.

### 2.3 Verificador de fidelidad/grounding: falta, con una redefinición importante

Sí falta — es un producto educativo escribiendo en los apuntes del alumno. Pero la faithfulness clásica de RAG ("todo claim respaldado por chunks recuperados") **no aplica literal**: el completado existe precisamente porque el contenido **falta** en los chunks (coverage < umbral ⇒ `missing_aspects`). El conocimiento nuevo sale del modelo guiado por `atom.statement` + `criteria`, no de la evidencia. La verificación correcta tiene dos partes:

1. **Consistencia** (verificable contra evidencia): lo generado no CONTRADICE los chunks del alumno ni el syllabus — misma notación, misma terminología, sin definiciones en conflicto; y las citas declaradas (`atom_change_source`) realmente respaldan las partes del contenido que dicen respaldar (precisión de citación).
2. **Guardia de alucinación** sobre los claims nuevos: ¿el contenido ataca los `missing_aspects` declarados? ¿los claims fácticos son internamente consistentes y plausibles a juicio de un checker?

Implementación recomendada v1: **no** un agente aparte con loop propio — un **pase de verificación** después de que el loop converge, cuyo score se persiste en `atom_change.confidence` (columna ya existente — el modelo lo anticipó) y cuyo detalle va a una columna nueva propuesta `atom_change.verification jsonb` (enmienda E7b, §9). Bajo un piso de confianza (p.ej. 0.8): **no se escribe al connector**, se libera el hold y se marca el átomo para revisión. Parte del chequeo de consistencia puede plegarse como criterios extra del juez in-loop (misma llamada); la precisión de citación conviene como pase separado barato (Haiku) para evitar que el generador se auto-apruebe.

### 2.4 Humanizer: se pliega al generador

Como etapa separada es dañino en cualquier posición: si corre **después** de la verificación, la invalida (re-escritura LLM post-verificación puede alterar hechos); si corre después de la serialización (orden propuesto por el usuario) es directamente incoherente — humanizar JSON de bloques Notion no significa nada. Y como pase previo agrega una llamada LLM entera para algo que es **condicionamiento de estilo del generador**: el retrieval ya trae chunks de la página destino (`heading_path` + contenido vecino); se le dan al generador como few-shot de la voz/formato del alumno ("escribí como continúan estos apuntes: mismo tono, misma densidad, mismo uso de listas/negritas"). Si a futuro producto quiere voice-matching más agresivo, se agrega un rewriter **antes** de la verificación con contrato "prohibido agregar/quitar claims" y se re-verifica — pero v1 no lo necesita.

### 2.5 `infer_syllabus` (A4): fuera de este flujo, pero es su dependencia dura

No entra al loop: es un job upstream (`infer_syllabus`) que corre al subir/versionar el syllabus y, por D2, rehace todo desde cero — cadencia y ciclo de vida distintos. **Pero** este flujo consume su output como contrato: la granularidad de `atom.criteria` determina la granularidad de `coverage`, que determina la economía del loop (§4 y §11). El diseño del prompt de A4 (statement 2–4 oraciones embebible + rúbrica ~5 criterios con pesos) debe resolverse en su propia fase, con la restricción explícita de que **la rúbrica es también la condición de salida de este loop** — un criterio no gradeable ("entiende bien el tema") produce loops que no terminan.

### 2.6 Retrieval: tool determinística

No es un agente. Es una query: `WHERE user_id = $tenant AND subject_id = $subject ORDER BY embedding <=> $atom_embedding LIMIT k` — el query vector es `atom.embedding` (del statement, ya persistido), no hay query-rewriting ni multi-hop que justifique agencia. Función pura compartida **por identidad de código** entre `match_atoms` y el loop de `complete_atom` (consistencia de instrumento, §2.1). Sin rerank: Cohere no está habilitado en la cuenta y para matching estrecho statement↔chunks con k=10–12 un reranker no mueve la aguja; si una eval de recall lo desmiente, se pide acceso en ese momento.

## 3. Orden del pipeline: el propuesto está mal en la cola

Propuesto: generar → adaptar formato → humanizar → escribir. **Incorrecto**: la serialización debe ser lo ÚLTIMO (determinística, en el flush del writeback), y nada LLM puede correr después de la verificación de fidelidad. Orden correcto:

```
hold créditos (D3)
→ retrieval (tool determinística, tenant-filtered top-k)
→ juez E6 baseline (coverage_before, missing_aspects)        [si ≥ umbral: release y salir]
→ LOOP (≤ max_iterations):
    generador (missing_aspects + evidencia + estilo de la página destino) → borrador markdown
    juez E6 sobre evidencia + borrador-chunkeado (mismo instrumento)      → coverage candidato
    exit si coverage ≥ umbral ∨ sin progreso ∨ iteraciones agotadas
→ verificación de fidelidad/consistencia → confidence         [< piso: release, no writeback]
→ persistir atom_change (content = markdown canónico, citas, coverage_before/after, confidence)
→ job writeback (E5): GROUP BY source_id → serializador determinístico mdast→bloques → append batch
→ commit créditos on applied | release on failure
```

Razones: (1) la validación de fidelidad se hace **una vez, sobre el contenido canónico**, no por formato; (2) el contenido que se congela en `atom_change`/`idempotency_key` es exactamente lo verificado; (3) la serialización en el flush mantiene el retry idempotente byte a byte; (4) el "humanizado" ya ocurrió dentro del generador.

## 4. Diseño del loop

- **Condición de salida:** `status='present' ∧ coverage ≥ COVERAGE_THRESHOLD`, medido por el juez E6 sobre evidencia+borrador. **Interacción directa con §11:** con rúbrica de ~5 criterios y scoring {1, 0.5, 0} a pesos iguales, los coverage alcanzables son múltiplos de 10 ⇒ **exigir ≥95 es exigir 100 exacto**: el loop solo sale "satisfecho" con borradores juez-perfectos. Esperar tasa alta de salidas por agotamiento mientras D7 no se resuelva. Este flujo convierte la tensión de §11 de teórica en factura: cada punto de exigencia extra son iteraciones × tokens × créditos. Recomendación al usuario (decisión de producto, no la tomo yo): resolver D7 **antes** del GA de este flujo, preferentemente opción 3 de §11 (rúbrica más granular) + evaluar umbral 85–90; la constante no se toca hasta esa decisión.
- **`max_iterations` = 3** (1 generación inicial + 2 refinamientos guiados por `missing_aspects`). La literatura de self-refine y la economía del costo coinciden: el retorno marginal después de la 2ª corrección es bajo; más iteraciones amplifican costo sin mover coverage con rúbrica discreta.
- **Detección de no-progreso (salida temprana):** cortar si `coverage(n) ≤ coverage(n−1)` (sin mejora estricta) **o** si el set de `missing_aspects` (por `criterion key`) se repite idéntico entre dos iteraciones — el generador está atascado contra el mismo criterio.
- **Qué se persiste por iteración:** cada juicio in-loop es una fila `match_result` (auditable, da historia de convergencia) **marcada como no-canónica** — enmienda E7a (§9): sin marca, el caché `atom.coverage` (= "último match_result") se corrompería con mediciones simuladas de borradores nunca aplicados. Las citas del juez in-loop generan `atom_source` solo para chunks reales (el borrador no es chunk; `atom_source.chunk_id` ya es nullable). Los borradores intermedios NO se persisten como `atom_change` (es audit de completados aplicados, uno por completado); si se quiere trazabilidad de drafts, van a `job.payload`.
- **Si nunca alcanza el umbral — best-effort con piso, no fallo seco:**
  - **Fallo seco** (release, sin writeback) desperdicia contenido que puede estar a un criterio-de-0.5 de perfecto — con umbral≡100 sería el resultado *típico*. Malo.
  - **Best-effort recomendado:** escribir la mejor iteración **si** `coverage_candidato ≥ coverage_before + margen` (p.ej. +15 puntos) **y** `confidence ≥ piso` del verificador. Commit de créditos; `coverage_after < umbral` queda registrado y visible en UI como "mejorado, incompleto".
  - **Guardia anti-churn obligatoria del best-effort:** un átomo best-effort queda bajo el umbral para siempre ⇒ cada re-sync con edición del alumno lo re-encolaría (D5) eternamente. Regla de re-encolado: `complete_atom` se re-encola solo si `coverage_actual < (coverage_after del último atom_change − ε)` — es decir, solo si algo se **perdió** respecto del último completado (el alumno borró contenido) — o si no existe `atom_change` previo. Se implementa con una query sobre `atom_change` existente; sin cambios de schema. Opcional: cooldown de N días por átomo.
- **Créditos:** precio fijo en créditos por átomo completado (simplicidad de producto y de ledger): `hold` dimensionado al peor caso (max_iterations) antes del job, `commit` completo cuando el writeback queda `applied`, `release` completo en cualquier aborto (sin progreso, verificación fallida, error). No prorratear por iteración: complica el ledger para nada.

## 5. Contratos de salida estructurada (Zod → `packages/contracts`)

> Nota de realidad del repo: los docs dicen `packages/schemas`; el paquete real es **`packages/contracts`** — van ahí. Todos los outputs LLM se obtienen con **structured outputs** (soportado en Bedrock para los modelos Claude actuales): schema Zod → JSON Schema estricto, validación en el borde, 1 retry ante fallo de validación.

**`JudgeResultSchema`** — lo que devuelve el juez (idéntico para `match_atoms` y para el loop):

```
{ status: 'absent'|'mentioned'|'present',
  coverage: number (0–100) | null,           // null salvo present (invariante de atom/match_result)
  criteriaResults: [{ key: string, score: 0|0.5|1, note?: string }],
  missingAspects: [{ criterionKey: string, description: string }],
  citations: [{ chunkId: uuid, coveredCriteria: string[] }] }   // solo chunks reales
```

Mapeo 1:1: fila `match_result` (`status`, `coverage`, `criteria_results`, `missing_aspects`; `judge_model` y `judge_prompt_version` los inyecta el código, NO el modelo) + N filas `atom_source` (`atom_id`, `match_result_id`, `chunk_id`, `source_id` derivado del chunk, `covered_criteria`; `similarity_score` viene del retrieval, nunca del LLM). Sin tablas nuevas.

**`CompletionDraftSchema`** — lo que devuelve el generador por iteración:

```
{ contentMarkdown: string,                    // markdown canónico = el IR (mdast se deriva determinísticamente)
  targetsMissingAspects: string[],            // criterion keys que declara atacar
  citedChunkIds: uuid[] }                     // en qué evidencia se apoya/continúa
```

Mapeo (solo la iteración aceptada): `atom_change.content` = `contentMarkdown`; `citedChunkIds` → filas `atom_change_source`; `coverage_before`/`coverage_after` de los juicios baseline/final; `credits_used` del hold; `job_id` del job.

**`FidelityVerdictSchema`** — lo que devuelve el verificador:

```
{ consistent: boolean,                        // no contradice chunks/syllabus
  contradictions: [{ claim: string, chunkId?: uuid, note: string }],
  citationPrecision: number (0–1),            // citas declaradas que realmente respaldan
  confidence: number (0–1) }
```

Mapeo: `confidence` → `atom_change.confidence` (existente); el detalle → **enmienda propuesta E7b** `atom_change.verification jsonb NULL` (§9). Alternativa sin enmienda: descartar el detalle y loggearlo — aceptable pero pierde auditabilidad del "por qué no se escribió".

**Los serializadores no tienen contrato LLM** — son funciones tipadas `mdast → NotionBlock[]` / `mdast → docs$BatchUpdateRequest` con tests de unidad/propiedad.

## 6. Modelo por step + costo/latencia (Bedrock, us-east-1)

⚠ **Verificación pendiente obligatoria:** confirmar con el MCP de Bedrock que los modelos Claude están habilitados (model access) en la cuenta `445363793757` — el snapshot verificado 2026-07-12 solo listó modelos de embedding. IDs en Bedrock llevan prefijo: `anthropic.claude-sonnet-5`, `anthropic.claude-haiku-4-5`, `anthropic.claude-opus-5`. En Bedrock están disponibles structured outputs, adaptive thinking/effort, prompt caching (manual, no automático) y token counting; **no** hay Batches API de Anthropic (el batch inference propio de Bedrock al 50% existe por la vía legacy — no contar con él para este flujo, que además es interactivo/job-driven).

| Rol | Modelo recomendado | Racional | Precio lista (in/out por 1M) |
|---|---|---|---|
| **Juez** (match + loop-exit) | `anthropic.claude-sonnet-5` | Scoring de rúbrica exige consistencia y seguimiento fiel de instrucciones más que capacidad tope; near-Opus en juicio estructurado. Candidato a bajar a Haiku 4.5 **solo** tras eval de acuerdo juez-vs-juez (§7.1) | $3 / $15 (intro $2/$10 hasta 2026-08-31, corroborado en la página de Bedrock) |
| **Generador** | `anthropic.claude-sonnet-5` default; **escalación** a `anthropic.claude-opus-5` solo para átomos que agotaron el loop en Sonnet | Calidad importa (se escribe en apuntes reales), pero pagar Opus por defecto duplica COGS para un delta no probado en este dominio; la escalación compra el delta solo donde hizo falta | Sonnet $3/$15 · Opus $5/$25 |
| **Verificador** | `anthropic.claude-haiku-4-5` (o plegado al juez) | Chequeo de consistencia/citas es tarea acotada; modelo distinto al generador mitiga self-preference | $1 / $5 |
| Humanizer | — (eliminado, plegado al generador) | §2.4 | — |

**Costo por átomo completado (orden de magnitud).** Presupuesto de tokens por llamada: ~10 chunks × ~300 tok + atom/rúbrica ~500 + scaffold ~1k ≈ **5k input**; juez ~0.5k output, generador ~1k output. Caso típico (2 iteraciones = 3 juicios + 2 generaciones + 1 verificación): ~25–30k input, ~3.5k output ⇒ **≈ $0.13 a precio lista Sonnet; ≈ $0.09 con precio intro; ≈ $0.05–0.10 con prompt caching** (el prefijo chunks+rúbrica+system es estable dentro del loop; cache read ≈ 0.1× — colocar `cache_control` manualmente, en Bedrock no hay auto-caching). Peor caso (3 iteraciones + escalación Opus): **≈ $0.50–0.70**. Embeddings del borrador para el chunk-simulado: ruido (Titan V2 $0.02/1M).

**Ligadura al ledger (D3):** el precio en créditos por átomo debe cubrir el **peor caso** de COGS (~$0.7) + margen, porque el `hold` es previo y fijo; con el caso típico en ~$0.10, el margen real es cómodo. Registrar tokens reales por completado en telemetría (no schema) para recalibrar el precio del crédito con datos.

**Latencia:** juez 5–15 s, generador 10–30 s ⇒ **1–2.5 min por átomo** (loop completo + verificación), más el writeback batcheado por página. Es un job async con `processing_status` para la UI — aceptable; no diseñar nada síncrono sobre esto.

**Dev/local (Ollama):** los prompts correrán también contra modelos locales para desarrollo; **ninguna eval de calidad ni umbral se calibra contra Ollama** — los gates se miden exclusivamente contra los modelos Bedrock de producción.

## 7. Evals — qué medir para no volar a ciegas

No existe suite de evals en el repo aún; este flujo es la razón para crearla (misma fase de implementación, no después). Gates propuestos:

1. **Estabilidad juez-vs-juez (reproducibilidad):** mismo (átomo, evidencia) × 5 corridas → acuerdo de `status` = 100%, desvío de `coverage` ≤ medio escalón de rúbrica (≤5 pts), acuerdo por-criterio (kappa ≥ 0.8). Crítico porque `match_result` se compara **en el tiempo**: un juez ruidoso fabrica "caídas de coverage" que disparan completados fantasma (= créditos del alumno).
2. **Validez del juez:** golden set humano (20–50 pares átomo↔evidencia con status/banda de coverage esperados). Gate: accuracy de status ≥ 90%, MAE de coverage ≤ 10 pts. Este set es también el ancla contra el self-preference bias (juez y generador son la misma familia de modelo).
3. **Fidelidad del generador:** tasa de contradicción contra chunks/syllabus ≈ 0 (checker de modelo distinto), precisión de citación ≥ 0.9 (las `atom_change_source` citadas respaldan de verdad).
4. **Economía del loop (regression gate en CI):** distribución de iteraciones-hasta-salida, % de salidas best-effort, costo medio por átomo ≤ presupuesto. Si un cambio de prompt duplica las iteraciones medias, el CI lo tiene que decir antes que la factura.
5. **Retención de coverage post-writeback (anti-churn, la eval más importante de este diseño):** simular append → re-chunk (misma función A1) → re-match canónico sobre el golden set y exigir `|coverage_post_sync − coverage_final_loop| ≤ 5 pts`. Es el test directo del riesgo §2.1.
6. **Round-trip de serializadores (tests determinísticos, no LLM):** mdast→Notion blocks→normalize→hash estable e idempotente; propiedades sobre límites (100 bloques/append, rich_text 2000 chars, degradación GDocs).
7. **Disciplina de versionado del instrumento:** cualquier bump de `judge_prompt_version` o `judge_model` ⇒ re-baseline del golden set y corte explícito en las comparaciones temporales de `match_result` (el schema ya registra ambos — usarlos: nunca comparar coverage entre versiones de instrumento).

## 8. Riesgos y cómo verificar

1. **Churn por instrumento divergente** (riesgo #1): mitigado por instrumento único compartido por identidad de código + eval §7.5 + guardia de re-encolado (§4). *Verificar:* eval de retención en CI antes de habilitar writeback real.
2. **Umbral 95 con rúbrica discreta (§11):** el loop lo transforma en costo directo (salidas best-effort dominantes). *Verificar:* medir % best-effort en la eval §7.4 y llevar el dato a la decisión D7 — es exactamente la evidencia que la decisión de producto necesita.
3. **Acceso a modelos en la cuenta:** no verificado en esta sesión (MCP caído). *Verificar:* `bedrock_list_foundation_models` + model access en consola antes de T-implementación; si Claude no está habilitado, pedir acceso (trámite de consola, no de diseño).
4. **Pricing:** Sonnet 5 intro $2/$10 hasta 2026-08-31 corroborado en la página de Bedrock (fetch 2026-07-29); post-intro $3/$15. Los números de §6 usan precio lista para no diseñar sobre un descuento que expira. *Verificar:* Cost Explorer tras el primer lote real.
5. **Self-preference (juez aprueba a su propio modelo generador):** mitigado por golden set humano (§7.2) y verificador de familia/modelo distinto para citas; opcional: segunda opinión periódica con otro modelo para medir divergencia.
6. **Páginas que crecen sin límite** (append best-effort repetido): mitigado por la guardia de re-encolado + cooldown; considerar a futuro (producto) consolidar appends previos de ally en vez de apilar.

## 9. Enmiendas propuestas al data-model (mínimas, marcadas — decisión del architect)

- **E7a — `match_result.phase`** (`text check in ('sync','completion_iter','completion_final')`, default `'sync'`) **+ `match_result.job_id uuid NULL FK job`**. Justificación: los juicios in-loop son filas de audit valiosas (historia de convergencia) pero NO pueden alimentar el caché `atom.coverage/status`, que hoy se define como "último match_result". Regla de caché revisada: se actualiza solo desde `phase='sync'` o `phase='completion_final'`. Sin esto, el loop corrompe el caché con mediciones de borradores no aplicados.
- **E7b — `atom_change.verification jsonb NULL`.** Justificación: persistir el detalle del verificador (contradicciones, precisión de citas) junto al `confidence` existente; explica auditablemente por qué un completado no se escribió. Opcional — si el architect lo rechaza, el detalle va a logs y solo queda el score.
- **Sin tablas nuevas.** `match_result`, `atom_source`, `atom_change`, `atom_change_source`, `writeback_operation(+puente)` y el ledger cubren todo el flujo tal como están.

---

## Resumen ejecutivo

El flujo agéntico correcto tiene **2 roles LLM** (el juez E6 reutilizado como condición de salida del loop + el generador iterativo) **+ 1 pase de verificación de fidelidad** (el faltante real de la propuesta), con retrieval y adaptadores de formato como **código determinístico** y el humanizer **plegado al generador** como condicionamiento de estilo. El orden correcto pone la verificación antes de persistir y la serialización al final, en el flush del writeback. El loop: mismo instrumento que el re-sync (o hay churn infinito), `max_iterations=3`, salida temprana por no-progreso, **best-effort con piso de mejora + guardia de re-encolado**, hold→commit/release de créditos por precio fijo. Modelos: Sonnet 5 para juez y generador (escalación puntual a Opus 5), Haiku 4.5 para verificación; **~$0.05–0.15 por átomo típico, ~$0.7 peor caso**. La tensión D7 (§11) deja de ser abstracta: con rúbrica discreta, umbral 95 ≡ exigir borradores juez-perfectos — resolverla antes del GA de este flujo, con los datos que la eval de economía del loop va a producir.

## Fuentes

1. `docs/architecture/01-data-model.md` Rev 3 — E5/E6, §4–§8, §11 (leído 2026-07-29).
2. `docs/architecture/00-planning.md` — §2 (D1–D7), §6 flujos, §7 lane AI A1–A4.
3. `docs/pipelines/2026-07-14-notion-connector/00-architecture.md` — §2 (aplanamiento), §10 (writeback append, límites de la API de Notion: `PATCH /blocks/{page_id}/children` ≤100 bloques).
4. AWS Bedrock pricing page (fetch 2026-07-29): batch −50% (vía legacy), prompt caching, y precio intro $2/$10 (Sonnet 5) hasta 2026-08-31.
5. Referencia actual de modelos/API Claude (claude-api skill, cache 2026-06): precios first-party Sonnet 5 $3/$15 (intro $2/$10), Haiku 4.5 $1/$5, Opus 5 $5/$25; IDs Bedrock con prefijo `anthropic.`; disponibilidad por plataforma (Bedrock: structured outputs ✅, prompt caching manual ✅, Batches API ❌).
6. Snapshot de cuenta 2026-07-12 (`bedrock_list_foundation_models`, advisory `2026-07-12-db-access-orm-vs-bun-sql`) — solo embeddings verificados; **acceso a modelos Claude en la cuenta: pendiente de verificación** (MCP de Bedrock no disponible en esta sesión).
7. Estado real del repo (2026-07-29): contratos en `packages/contracts` (no `packages/schemas`); `packages/intelligence` es un stub; no existe suite `__eval__` aún.
