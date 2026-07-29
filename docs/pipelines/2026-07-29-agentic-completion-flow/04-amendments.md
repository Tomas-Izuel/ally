# ally — Enmiendas de sesión al flujo agéntico de completado

> Estado: **PROPUESTA — PENDIENTE DE APROBACIÓN.** Nada de esto se implementa hasta que el usuario apruebe.
> Fecha: 2026-07-29 (posterior a `00-architecture.md` y `ai-advisory.md` del mismo día).
> Documentos hermanos: [`00-architecture.md`](./00-architecture.md) · [`01-tasks.md`](./01-tasks.md) ·
> [`ai-advisory.md`](./ai-advisory.md).
>
> **Procedencia.** Estas enmiendas se produjeron **en conversación con el usuario después** de que el
> `software-architect` y el `ai-advisor` terminaran sus documentos. No las contradicen por error: las
> **superan** en los puntos listados en §0. Append-only a propósito — los docs de cada etapa conservan su
> autoría y su diff queda revisable a ojo (CLAUDE.md).
>
> **Nomenclatura.** `S1…S4` = enmiendas de esta sesión. `E8` continúa la serie de enmiendas al
> [data-model](../../architecture/01-data-model.md) (E1–E6 aplicadas, E7a/E7b propuestas).

---

## 0. Índice de lo que queda superseded

| Dónde | Qué dice hoy | Enmienda |
|---|---|---|
| `00-architecture.md` §4.7, fila 6 (`verify`) | `verify` = **1 LLM call**, post-loop | **S1** — corre **por ronda, dentro del loop**, hasta N llamadas |
| `00-architecture.md` §5, diagrama ASCII del runner | `[ generate ⇄ judge ]×N ─▶ verify ─▶ persist` | **S1** — `[ generate ⇄ (judge ∥ verify) ]×N ─▶ persist` |
| `00-architecture.md` §6.1, fila "Pipeline de 6 tipos de step" | acepta `verify` como pase post-loop | **S1** |
| `00-architecture.md` §6 **D‑5** | elige entre *AI SDK* y *Converse nativo* | **S2** — ambas quedan segundas; falta evaluar el SDK oficial de Bedrock |
| `00-architecture.md` §3.4 / §6 D‑4 (dimensionado del `hold`) | `hold` = `maxRounds × costo/ronda` con 2 llamadas por ronda | **S1** — la ronda pasa a 3 llamadas; el `hold` queda corto |
| `ai-advisory.md` §6, eval 1 (reproducibilidad del juez) | 5 corridas del mismo par, σ(coverage) ≤ 5 pts | **S3** — no puede apoyarse en `temperature: 0`; el parámetro devuelve **400** |
| `ai-advisory.md` §5 (costo por átomo) | ~$0.13 típico / ~$0.50–0.70 peor caso | **S1 + S3** — sube por la verificación per-ronda, y el ahorro por caché no está garantizado |
| Modelo de planes (todo el pipeline) | todo el flujo detrás de un `hold` de créditos | **S4** — el juez pasa a ser gratuito y sin cobro |
| `00-architecture.md` §4.7, entre steps 1 (`retrieve`) y 2 (`judge`) | el juez corre siempre después del retrieval | **S5** *(aditivo, no superseded)* — gate determinístico por `evidence_hash`: si la evidencia no cambió, el juez **no** corre |

> **Trampa de numeración, sin enmienda:** `00-architecture.md` §6 usa **D‑7** para "Writeback (job separado)",
> mientras que `docs/architecture/00-planning.md` usa **D7** para "umbral de completitud = 95". Son decisiones
> distintas con el mismo identificador. Al citarlas, calificar siempre con el documento.

---

## S1 — El verificador de fidelidad corre **por ronda, dentro del loop**

### Qué cambia

```
ANTES (00-architecture.md §4.7 / §5):
  retrieve ─▶ judge(r0) ─▶ [ generate ⇄ judge ]×N ─▶ verify ─▶ persist

AHORA:
  retrieve ─▶ judge(r0) ─▶ [ generate ─▶ (judge ∥ verify) ─▶ decide ]×N ─▶ persist
```

`judge` y `verify` se lanzan **en paralelo** dentro de cada ronda: son independientes (toman el mismo borrador
y la misma evidencia), así que no se paga latencia serializada — y el run ya está en 1–2.5 min por átomo.

**Condición de salida:** `coverage ≥ COVERAGE_THRESHOLD` **∧** `consistente`. El fallo de cualquiera de los dos
produce feedback para la ronda siguiente: `missing_aspects` del juez y `contradictions` del verificador entran
juntos al prompt del generador.

### Por qué NO se funde con el juez

El usuario preguntó si el juez no podía verificar fidelidad iterando sobre el borrador. No puede, por tres
razones independientes — cualquiera de ellas alcanza:

1. **El score del juez es la función objetivo del loop.** El generador optimiza para subir coverage, y una
   afirmación **inventada puntúa igual que una verdadera**: una frase plausible que ataca el criterio 3 marca el
   criterio 3 como cubierto, sea cierta o no. La función de scoring del juez **premia** el modo de falla que el
   verificador existe para atrapar. Fundirlos es pedirle a una llamada que maximice un score y se audite por
   haberlo gameado. El optimizador no puede ser el auditor de lo que optimiza.
2. **El instrumento está compartido con el re-sync por construcción.** La regla anti-churn exige que el juez
   in-loop y el de `match_atoms` sean el **mismo código, mismo `judge_prompt_version`**. Todo lo que se le
   agregue al juez aterriza también en el re-sync, donde no hay borrador y no hay pregunta de fidelidad. Las dos
   salidas son malas: dos prompts bajo un mismo `judge_prompt_version` (el audit trail miente), o fidelidad
   también en el juez canónico (y el churn vuelve).
3. **Se pierde la mitigación de self-preference.** Juez y generador son la misma familia; el verificador es de
   **modelo distinto** a propósito (`ai-advisory.md` §5). Un tercero de la misma familia no es control
   independiente.

Y una razón mecánica: el juez **trocea** el borrador con la función de chunking de A1 (para simular la medición
post-writeback); el verificador lo lee **entero**, porque una contradicción vive entre dos párrafos que pueden
caer en chunks distintos. Distinto tratamiento del mismo input ⇒ dos llamadas.

### Reglas nuevas que esto obliga

- **Coverage no medible.** Si la fidelidad falla en una ronda, el `coverage` de esa ronda **no cuenta** como
  medición de progreso: es coverage-de-una-mentira, y usarlo para la detección de no-progreso corrompe la señal
  de control. Se descarta, y la ronda **no** consume el contador de estancamiento.
- **Segundo eje de abort.** Además de "el coverage no sube", cortar si el verificador **rechaza la misma
  afirmación dos rondas seguidas**: significa que el generador no tiene grounding para ese claim y no lo va a
  conseguir insistiendo. Es señal más fuerte que el estancamiento de coverage porque es específica.

### Persistencia

Sin tablas nuevas. Los veredictos **intermedios** van a `agent_step` (igual que los juicios de borrador, por la
resolución del architect sobre E7a: los intermedios **no** escriben `match_result`, así el caché `atom.coverage`
no puede corromperse). Solo el veredicto **final** aterriza en `atom_change.confidence` + `atom_change.verification`
(E7b, ya aceptada).

### Costo — sin maquillar

De ~6 llamadas por átomo (3 juicios + 2 generaciones + 1 verificación) a **hasta 9** en el peor caso: del orden
de **+40–50%** sobre la estimación del advisory §5 — que ya estaba marcada como **no verificada** (sin AWS MCP
en esa sesión).

**Consecuencia directa sobre D‑4:** el `hold` está dimensionado a `maxRounds × costo/ronda` asumiendo 2 llamadas
por ronda. Con 3, el hold queda corto. Hay que re-dimensionarlo **antes** de fijar el precio en créditos.

Compensación parcial que **solo existe en este diseño**: la verificación per-ronda es el único caso donde cachear
el prefijo del verificador rinde. Un pase único es una sola llamada — escritura a 1.25× sin ninguna lectura, o
sea pérdida neta. Per-ronda es 1 escritura + hasta 2 lecturas a 0.1×. Con la salvedad de **S3**: si el
verificador es Haiku 4.5, su prefijo estable debe superar los **4096 tokens** o no cachea nada, en silencio.

---

## S2 — Transporte: falta evaluar el SDK oficial de Bedrock (revisa D‑5)

**D‑5 tal como está planteada está incompleta.** Presenta dos opciones —`ai@7` + `@ai-sdk/amazon-bedrock` vs
Converse nativo con `toolConfig`— y ninguna es la recomendada por Anthropic para este caso.

**El camino oficial es el cliente *Mantle* del SDK de Anthropic para Bedrock** (`@anthropic-ai/bedrock-sdk` →
`new AnthropicBedrockMantle({ awsRegion })`). Expone la **Messages API completa** sobre Bedrock; `AnthropicBedrock`
sin `Mantle` es explícitamente el camino legacy de `InvokeModel`. Con eso:

- **Structured outputs nativo:** `output_config: { format: zodOutputFormat(JudgeResultSchema) }` +
  `client.messages.parse()`, que valida la respuesta contra el schema de Zod. Toma los contratos de
  `packages/contracts` directo — sin traducción, sin parse a mano.
- **Cache points explícitos:** `cache_control: { type: "ephemeral" }` por bloque, que es el requisito duro que
  el advisory §6 impuso sobre D‑5.
- **Model IDs con prefijo `anthropic.`** en Bedrock (`anthropic.claude-sonnet-5`, etc.).

Emular esto sobre Converse a mano significa structured output vía forced tool-use + colocación manual de cache
points: trabajo real, cero valor diferencial.

### Tercera opción, no evaluada por nadie: Claude Platform on AWS

`@anthropic-ai/aws-sdk` → `AnthropicAws()`. Operado por Anthropic con **paridad de features el mismo día**, pero
autenticado por **SigV4 con IAM de AWS** y facturado por AWS Marketplace; model IDs **sin** prefijo. Gana sobre
Bedrock en dos cosas que tocan este diseño: tiene **automatic prompt caching** (Bedrock **no** — en Bedrock los
`cache_control` van a mano, sí o sí) y no arrastra la máscara de features de Bedrock. Requiere `AWS_REGION` +
`ANTHROPIC_AWS_WORKSPACE_ID`, o sea que es una decisión de **procurement**, no técnica.

**Consecuencia si se elige:** **Titan V2 vive solo en Bedrock** (es un modelo de Amazon). Los embeddings se
quedan en Bedrock pase lo que pase ⇒ dos clientes. Manejable —son responsabilidades distintas y ya viven en
paquetes distintos— pero hay que decidirlo **antes** de escribir `packages/intelligence`, que hoy tiene cero
código (verificado).

### No verificado

- **Compatibilidad con Bun** de `@anthropic-ai/bedrock-sdk` y `@anthropic-ai/aws-sdk`: **no medida**. El
  architect verificó empíricamente LangGraph, Mastra, drizzle bun-sql, `Bun.redis` y Langfuse/OTel; estos dos
  SDKs llegaron después y **no pasaron por esa prueba**. Es criterio eliminatorio: hay que correrlo.
- **Conteo de dependencias**: no medido (contra 24/25/255 que sí se midieron para las otras opciones).
- **Model access de Claude en la cuenta `445363793757`**: sigue sin verificar. Bloquea Fase C.

---

## S3 — Trampas de API verificadas que cambian diseño y evals

Verificado contra la referencia de la API de Claude (no contra la cuenta AWS, que sigue sin MCP).

| # | Hecho | Qué rompe |
|---|---|---|
| 1 | **`temperature` / `top_p` / `top_k` devuelven 400** en Opus 5, Sonnet 5, Fable 5 y Opus 4.8/4.7 | **La eval de reproducibilidad del juez** (`ai-advisory.md` §6, eval 1) no puede apoyarse en `temperature: 0`. El determinismo se busca con `effort: "low"` + prompt más ajustado, y la varianza residual pasa a ser una **propiedad del instrumento que hay que medir**, no eliminar. Reescribir la eval antes de correrla. |
| 2 | **Opus 5 piensa por default** (omitir `thinking` = adaptive) y **`max_tokens` cubre thinking + respuesta juntos** | Dimensionar `max_tokens` ajustado al JSON esperado **trunca el JSON a mitad**. Desactivar thinking solo se acepta con `effort` ≤ `high` (con `xhigh`/`max` es 400). Aplica a cualquier step que use Opus 5 (la escalación del generador). |
| 3 | **El mínimo cacheable depende del modelo y no es monótono:** Opus 5 = 512, Sonnet 5 = 1024, **Haiku 4.5 = 4096** | Si el prefijo estable queda bajo el mínimo, **no cachea y no avisa** (`cache_creation_input_tokens: 0`). El ahorro ~$0.13 → ~$0.05 del advisory asume caché efectiva; en el verificador Haiku puede simplemente no existir. |
| 4 | **Bedrock no tiene automatic prompt caching** | Los `cache_control` se colocan **a mano**, siempre. Refuerza el requisito de D‑5 y es un punto a favor de Claude Platform on AWS (S2). |
| 5 | **Structured outputs descarta constraints numéricos** (`minimum`/`maximum`); `enum`/`const` **sí** se enforcean | `coverage` 0–100 y los pesos de la rúbrica **no** se validan en el borde del modelo: el SDK los chequea client-side, y un `coverage: 105` es error local que **consume un retry**. Usar `enum` donde el dominio sea discreto — el `score: 0 \| 0.5 \| 1` de la rúbrica sí queda enforceado. |
| 6 | Un schema nuevo paga **latencia de compilación** la primera vez; se cachea 24 h | Irrelevante en steady state; visible en la primera corrida de CI y tras cada bump de contrato. No confundir con una regresión. |

---

## S4 — Planes: **verificación (juez) en el plan free, completado en el plan pago**

> **Decisión de producto del usuario, 2026-07-29.** Registrada. El free tier **mide** coverage; el pago
> **completa** y escribe al connector.

Estratégicamente es coherente: el juez **es** el pitch de venta — mostrar el hueco gratis y cobrar por
llenarlo. Pero mueve el juez de "costo detrás de un hold" a "costo sin cobro", y eso tiene seis consecuencias.

### C0 — El costo del juez en free está **ACEPTADO** (decisión del usuario, 2026-07-29)

> «Asumimos el costo del juez en free tier […] por más que el costo suba, es el modelo de negocio con el que
> apuntamos a obtener permanencia de los usuarios y engancharlos al plan pago.»

Decisión tomada, no re-litigar. El juez es el gancho de conversión y su COGS es un costo de adquisición
explícito. **El `hold` de créditos no aplica al juez** — solo al completado.

**Precisión sobre el volumen (la premisa "se dispara una vez" es parcialmente correcta):**

- ✅ **Correcto:** el **×N del loop es del plan pago.** Las ~3 llamadas de juez por átomo que estima
  `ai-advisory.md` §5 pertenecen al ciclo `generate ⇄ judge`, que free no ejecuta. Ese multiplicador no toca al
  free tier.
- ⚠️ **Pero el juez no corre una sola vez por átomo.** El path canónico `match_atoms` se re-ejecuta en cuatro
  ocasiones y solo la primera es el baseline: (1) baseline al crear el átomo — una vez; (2) **cada subida de
  material** (`embed_sources` → `match_atoms`); (3) **cada re-sync donde cambió el `content_hash` de la página**
  (D5); (4) **nueva versión de syllabus** (D2 ⇒ se rehace todo).
- 🎯 **Y (2)+(3) SON el mecanismo de retención que se está comprando.** El alumno vuelve, sube apuntes, edita en
  Notion, ve moverse el coverage — eso es la permanencia, y es exactamente lo que dispara al juez. **El driver de
  costo y el de engagement son el mismo eje.** No es una objeción al modelo: es que el volumen es proporcional a
  la actividad real, no una constante por átomo. Dimensionar el forecast así.

**Acotación que ya existe en el diseño:** la regla anti-loop a nivel **página** (E5) hace que si el alumno no
editó, el re-sync **skipea la página entera** — no hay re-medición. El costo sigue actividad genuina, no polling.
Esto acota (3) bastante más de lo que sugiere su enunciado.

⇒ La palanca que falta es **S5** (gate de evidencia), no un cap de frecuencia. Un cap de frecuencia degradaría
justamente el bucle de retención que se está pagando; el gate de evidencia no degrada nada.

### C1 — El free tier tiene **tres** centros de costo sin cobro, no uno

| Job | Frecuencia | Costo | Acotado por |
|---|---|---|---|
| `infer_syllabus` | 1 × subject × versión de syllabus | **alto** (genera N átomos + rúbricas de un syllabus entero) | nº de subjects · cambios de syllabus |
| `embed_sources` | por material subido / editado | bajo por unidad, **volumen no acotado** | conducta del alumno |
| `match_atoms` (**el juez**) | átomos × eventos de re-sync | **alto × frecuencia más alta ⇒ dominante** | **nada hoy** |

El juez es la llamada **más frecuente de todo el sistema** (ver C0 para las cuatro ocasiones en que se
re-ejecuta). Con el costo ya aceptado (C0), la palanca **primaria** pasa a ser el **gate de evidencia de S5**
—determinístico, sin trade-off de producto— y no un cap de frecuencia, que degradaría el propio bucle de
retención. Cap de subjects queda como palanca secundaria (pregunta abierta 2).

### C2 — El modelo del juez debe ser **el mismo en free y en pago**. No negociable.

Tentación obvia: Haiku en free, Sonnet en pago. **Rompe el sistema**, y se deduce del propio schema —
`match_result` registra `judge_model` + `judge_prompt_version` precisamente porque mediciones de instrumentos
distintos **no son comparables**:

- **Confianza:** al upgradear, el coverage del alumno **cambia sin que cambie el contenido**. Se ve amañado en
  cualquier dirección que se mueva.
- **Anti-churn:** la guardia de re-encolado compara `coverage_actual < coverage_after − ε`. Con instrumentos
  distintos a cada lado, esa comparación no significa nada y puede disparar re-completados espurios.
- **Evals:** la suite de reproducibilidad y validez habría que correrla **dos veces**, una por instrumento.

La diferenciación de plan va en **qué podés hacer con la medición**, nunca en la medición.

### C3 — El plan necesita una **capacidad**, no `max_credits = 0`

Mecánicamente, free con `max_credits = 0` ya bloquea el completado (sin créditos no hay `hold`). Pero conflaciona
dos estados que necesitan UX y respuesta distintas: **"te quedaste sin créditos este mes"** (→ recargar) vs
**"tu plan no incluye esto"** (→ upgradear). Y hace imposible dar 3 completados de prueba en free sin convertirlo
en pago. Ver **E8**.

### C4 — La entitlement se chequea **una sola vez**, y el `hold` es el recibo

En el momento del `hold` (misma tx que el `INSERT job`, por D‑4): verificar la capacidad **antes** de reservar
créditos, con error distinguible (`plan_upgrade_required` ≠ `insufficient_credits`).

**Y no se re-chequea en el writeback**, aunque el `commit` cruce dos jobs (D‑4). Razonado explícitamente: si el
hold ya existe, la entitlement ya fue verificada y **el hold es el recibo**. Re-chequear al flush le tomaría los
créditos a un alumno que downgradeó mid-flight y no le entregaría nada — peor que el agujero que cierra. Un
downgrade **honra el trabajo en vuelo**.

### C5 — D7 (umbral 95) gana una dimensión de conversión y **sube de prioridad**

Con rúbrica discreta, umbral 95 ≡ exigir 100 ⇒ casi todo átomo no-perfecto queda bajo el umbral. Antes eso era
un problema de **costo** (el loop quema créditos). Ahora es la **superficie de producto del free tier**: el
alumno ve una pared de rojo. Dos lecturas posibles —"necesito esto" o "esto está amañado"— y en ambos casos el
número **deja de ser informativo**: sin gradiente no orienta sobre qué arreglar primero.

⇒ El argumento por la **opción 3 de §11** (rúbrica más granular) se fortalece: en free el coverage tiene que
**informar**, no solo ser un gate.

### C6 — Las evals importan **más**, no menos

Un juez ruidoso en free significa que el alumno ve el coverage moverse **sin haber tocado nada**. Deja de ser un
problema interno de costo y pasa a ser un **bug de confianza visible**. La eval 1 (reproducibilidad) es
bloqueante para el free tier — con la corrección de **S3-1** sobre cómo medirla.

### Preguntas de producto abiertas (no las invento)

1. ¿Cap de re-medición de coverage en free? (frecuencia máxima por subject — la palanca contra C1)
2. ¿Cap de subjects importados en free?
3. ¿Completados de prueba en free? Si sí, ¿cómo se distinguen del plan pago en el ledger (`kind='adjust'`?)
4. ¿El precio en créditos por átomo se recalcula? **Debe**, por el +40–50% de S1 sobre el `hold`.
5. ¿El free tier ve el contenido generado o solo el hueco? (si viera el contenido, el pago sería solo el
   writeback — modelo distinto)

---

## S5 — Gate de evidencia: no re-medir un átomo cuya evidencia no cambió

**El problema.** Hoy, si el alumno edita **una** página de una materia, el re-sync marca esa página como sucia y
se re-mide **todo átomo de la materia**. Pero el `coverage` de un átomo solo puede haber cambiado si cambió **su**
evidencia. Con 40 átomos por materia, una edición de una página cuesta 40 llamadas de juez de las cuales
típicamente 1–3 podían cambiar de resultado.

**El gate.** Antes de llamar al juez, correr el retrieval (SQL + pgvector — barato, ya es el step 1 del pipeline)
y hashear el resultado:

```
evidence_hash = sha256( join('|', ordered[ (chunk_id, chunk.content_hash) ] ) )
```

Si `evidence_hash` es **igual** al de la última medición de ese átomo ⇒ **no se llama al juez**, `atom.coverage` y
`atom.status` quedan como están. Si difiere ⇒ se mide.

**Por qué es correcto.** Tres casos al cambiar la página P:
1. el átomo **citaba** un chunk de P ⇒ su evidencia cambió ⇒ el hash cambia ⇒ se mide. ✅
2. no citaba P, pero los chunks nuevos de P **entran** en su top-k ⇒ el hash cambia ⇒ se mide. ✅
3. no citaba P y los chunks de P **no entran** en su top-k ⇒ el coverage no puede haber cambiado ⇒ se skipea. ✅

El caso 2 es el que obliga a correr el retrieval (no alcanza con mirar `atom_source`), y es justamente la parte
barata: es una query vectorial, no una llamada a un LLM.

**Propiedades.**

- **Determinístico.** Cero trade-off de producto, cero diferenciación de plan, no degrada el bucle de retención
  de C0 — a diferencia de un cap de frecuencia.
- **Mismo idioma que el repo.** Es el patrón `content_hash` / `idempotency_key` / `agent_step.input_hash` aplicado
  al retrieval. Nada conceptualmente nuevo.
- **Hace el coverage estable.** No se re-mide lo que no cambió ⇒ desaparece el flapping fantasma, que era
  exactamente el riesgo de confianza de **C6**. El gate no solo ahorra: mejora el producto.
- **Aplica a los dos planes.** En free recorta el volumen dominante; en pago recorta el baseline de `match_atoms`
  (no el loop, donde el borrador cambia cada ronda por definición y el hash cambia siempre).

**Interacción con el loop (importante).** Dentro del loop el borrador candidato es parte del input del juez, así
que el `evidence_hash` **siempre difiere** entre rondas y el gate nunca skipea — correcto, y hay que
implementarlo así explícitamente para que el gate no rompa el loop.

---

## E8 — Enmienda al data-model: capacidad de plan

> Continúa la serie E1–E7 de [`docs/architecture/01-data-model.md`](../../architecture/01-data-model.md) §1.

`plan` gana:

| col | tipo | constraints | rol |
|-----|------|-------------|-----|
| `can_complete` | boolean | NOT NULL default **false** | ¿este plan puede ejecutar `complete_atom` + `writeback`? |

Plan free = `price_cents = 0`, `max_credits = 0`, `can_complete = false`.

**Por qué una columna booleana y no `features jsonb`:** hoy hay **exactamente una** capacidad gateada. Un jsonb
invita a un framework de feature-flags que nadie pidió y que no se puede constrainear en SQL. Un booleano es una
línea de migración y se auto-documenta. Si aparece una segunda capacidad, se promueve entonces — el mismo
criterio con el que el architect eligió `atom.criteria jsonb` (sin ciclo de vida propio ⇒ jsonb) aplicado en
sentido inverso (dominio cerrado y consultado en el path de autorización ⇒ columna).

**Costo de la enmienda: cero.** Verificado en código: **no existe una sola línea de billing**. `plan`,
`user_plan`, `credit_transaction` e `invoice` no están en `packages/db/src/schema/` (solo `auth.ts`, `connector.ts`),
no aparecen en ninguna de las 4 migraciones, y el seed solo carga el catálogo `connector`. Esto es enmienda al
**spec**, no migración — la decisión llegó justo antes de construirlo.

Las columnas de metering del free tier (caps de subjects / de frecuencia de re-medición) **no se especifican
acá**: dependen de las preguntas abiertas 1 y 2 de S4. No inventar columnas antes de esa respuesta.

**Impacto en `01-tasks.md`:** la Fase B (T9–T11, ledger acoplado al ciclo del job) necesita el gate de
entitlement de C4 antes del `hold`. No reescribo las tareas acá; queda como dependencia registrada.

---

## E9 — Enmienda al data-model: `match_result.evidence_hash` (habilita S5)

`match_result` gana:

| col | tipo | constraints | rol |
|-----|------|-------------|-----|
| `evidence_hash` | text | NULL | hash del top-k ordenado `(chunk_id, chunk.content_hash)` que produjo **esta** medición |

Regla de skip: computar el retrieval del átomo, hashear, comparar contra el `evidence_hash` del `match_result`
más reciente. Iguales ⇒ no llamar al juez. *(Toda fila de `match_result` es canónica por E7a — los juicios
intermedios del loop viven en `agent_step` y nunca entran acá, así que no hay que filtrar por fase.)*

Nullable a propósito: las mediciones previas a esta enmienda no lo tienen, y `NULL` significa "no comparable ⇒
medir" — degrada al comportamiento actual, nunca a un skip incorrecto.

**Por qué en `match_result` y no en `atom`:** el hash pertenece a **una medición**, igual que `judge_model` y
`judge_prompt_version`. Ponerlo en `atom` lo volvería un caché más que hay que invalidar a mano y rompería la
comparación histórica. Mismo criterio que el architect usó para preferir `match_result` sobre
`atom.coverage_detail jsonb` (E6).

**Costo:** una columna nullable. `match_result` tampoco existe en código todavía (verificado: el schema solo
tiene `auth.ts` y `connector.ts`), así que es spec, no migración.

**Hay que definir junto con A1/A3 (`ai-advisor`):** el `k` del retrieval entra en el hash implícitamente. Si `k`
cambia, todos los hashes cambian y se re-mide todo — comportamiento **correcto** (cambió el instrumento de
retrieval), pero hay que saberlo: bumpear `k` es un evento de re-baseline, igual que bumpear
`judge_prompt_version`.

---

## Estado de las decisiones abiertas tras esta sesión

| # | Decisión | Estado |
|---|---|---|
| **D7** (planning maestro, umbral 95) | ABIERTA — y **sube de prioridad** por S4/C5 | usuario |
| Enmienda a **P7** (cola en Postgres `SKIP LOCKED`, Redis secundario) | ABIERTA | usuario |
| **D‑5** (provider) | **REABIERTA por S2** — hay una tercera y una cuarta opción sin evaluar; falta test de Bun | usuario + `ai-advisor` |
| Alcance a aprobar (solo Fase A) | ABIERTA | usuario |
| **S4** (juez free / completado pago) | **DECIDIDA** — con 5 preguntas de producto abiertas | usuario |
| **S4/C0** (asumir el COGS del juez en free como costo de adquisición) | **DECIDIDA** — volumen re-dimensionado: no es constante por átomo, es proporcional a la actividad | usuario |
| **S5** (gate de evidencia) + **E9** (`match_result.evidence_hash`) | PROPUESTAS — palanca primaria de costo, sin trade-off de producto | usuario |
| **E8** (`plan.can_complete`) | PROPUESTA | usuario |
| Model access de Claude en `445363793757` | SIN VERIFICAR — bloquea Fase C | trámite de consola |
| T1–T4 del connector sin commitear ni revisar | PENDIENTE — pasar por `code-reviewer` antes de abrir este slice | — |
