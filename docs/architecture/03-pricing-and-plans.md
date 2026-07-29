# ally — Pricing, planes y créditos

> **Contrato vigente** del modelo de negocio y su acoplamiento al sistema. Documento **durable**: se actualiza en
> su lugar.
> Documentos hermanos: [`00-planning.md`](./00-planning.md) (D3 créditos, D6 Mercado Pago) ·
> [`01-data-model.md`](./01-data-model.md) §1 y §12 (tablas e invariantes) ·
> [`02-intelligence.md`](./02-intelligence.md) (qué cuesta y por qué).
> Origen: [`docs/pipelines/2026-07-29-agentic-completion-flow/04-amendments.md`](../pipelines/2026-07-29-agentic-completion-flow/04-amendments.md) S4.
>
> Estado: **modelo decidido en su eje principal**, con cinco preguntas de producto abiertas (§5).
> **No implementado:** `plan`, `user_plan`, `credit_transaction` e `invoice` no existen en código.

---

## 1. El eje: se mide gratis, se completa pagando

> **Decisión de producto (2026-07-29).** La **medición de coverage (el juez) es gratuita**. El **completado
> (generación + verificación + writeback) es del plan pago.**

La lógica es de funnel: el juez **es** el pitch. Le muestra al alumno el hueco entre su syllabus y sus apuntes —
por materia, por unidad, por átomo — y ese hueco es la razón para pagar. Mostrarlo gratis es lo que produce
permanencia; cobrar por llenarlo es lo que convierte.

**Consecuencia estructural:** hay **costo LLM fuera de todo `hold` de créditos**. El ledger (D3) cubre el
completado; el juez no pasa por ahí. Eso es deliberado y está aceptado como **costo de adquisición** — ver §2.

### Cómo se gatea

Con `plan.can_complete` (**E8**), no con `max_credits = 0`. Ver `01-data-model.md` §1: un plan sin créditos
bloquearía el completado mecánicamente, pero conflaciona dos estados que necesitan respuestas distintas del
usuario:

| Estado | Error | Acción del usuario |
|---|---|---|
| `can_complete = false` | `plan_upgrade_required` | upgradear |
| `can_complete = true`, sin créditos | `insufficient_credits` | recargar |

Y con `max_credits = 0` como gate sería imposible dar completados de prueba en free sin convertirlo en plan pago.

| | free | pago |
|---|---|---|
| Descubrir materias, importar, subir syllabus | ✅ | ✅ |
| Embeddings del material (`embed_sources`) | ✅ | ✅ |
| Inferencia de units + átomos + rúbrica (`infer_syllabus`) | ✅ | ✅ |
| **Medición de coverage (`match_atoms`, el juez)** | ✅ | ✅ |
| **Completado (`complete_atom`: loop generador ⇄ juez ∥ verificador)** | ❌ | ✅ (créditos) |
| **Writeback al connector** | ❌ | ✅ |

---

## 2. El COGS del free tier

Aceptado explícitamente como costo de adquisición. Pero hay que dimensionarlo bien, porque **no es una constante
por átomo**.

### Tres centros de costo sin cobro

| Job | Frecuencia | Costo unitario | Acotado por |
|---|---|---|---|
| `infer_syllabus` | 1 × materia × versión de syllabus | **alto** (genera N átomos + rúbricas de un syllabus entero) | nº de materias · cambios de syllabus |
| `embed_sources` | por material subido o editado | bajo (Titan V2) | volumen que sube el alumno |
| **`match_atoms` (el juez)** | **átomos × eventos de re-medición** | **alto** | ver abajo |

El juez es el dominante: costo alto × la frecuencia más alta.

### El juez no corre "una sola vez"

El `×N` del loop **sí** es exclusivo del plan pago — free no ejecuta el ciclo `generate ⇄ judge`, así que no paga
ese multiplicador. Pero el path canónico `match_atoms` se re-ejecuta en cuatro ocasiones y solo la primera es el
baseline:

1. baseline al crear el átomo — **una vez**;
2. **cada subida de material** (`embed_sources` → `match_atoms`);
3. **cada re-sync donde cambió el `content_hash` de la página** (D5);
4. **nueva versión de syllabus** (D2 ⇒ se rehace todo).

**Y (2)+(3) SON el mecanismo de retención que se está comprando.** El alumno vuelve, sube apuntes, edita en
Notion, ve moverse el coverage — eso es la permanencia. **El driver de costo y el de engagement son el mismo
eje.** No se puede tener la retención sin el costo; lo que sí se puede es no pagar por trabajo redundante (§2.1).
Para el forecast: el volumen es proporcional a la **actividad**, no al número de átomos.

### 2.1 Las dos acotaciones que no cuestan producto

**Ya existe — anti-loop a nivel página (E5).** Si el alumno no editó, el re-sync **skipea la página entera**: no
hay re-medición. El costo sigue actividad genuina, no polling.

**Falta — gate de evidencia (E9).** Hoy, si el alumno edita **una** página, se re-mide **todo átomo de la
materia**: con ~40 átomos eso son 40 llamadas de juez de las cuales típicamente 1–3 podían cambiar de resultado.
El gate compara el hash del top-k contra el de la última medición y skipea el resto. Determinístico, y **mejora
el producto** además de ahorrar (estabiliza el coverage; ver `02-intelligence.md` §5).

> **Esta es la palanca primaria de costo del free tier — no un cap de frecuencia.** Un cap degradaría justamente
> el bucle de retención que se está pagando por tener. El gate no degrada nada.

---

## 3. El juez no se degrada por plan. Invariante.

La tentación obvia —modelo barato en free, bueno en pago— **rompe el sistema**, y se deduce del propio schema:
`match_result` registra `judge_model` y `judge_prompt_version` precisamente porque mediciones de instrumentos
distintos **no son comparables**.

- **Confianza:** al upgradear, el coverage del alumno **cambia sin que cambie el contenido**. Se lee como amañado
  en cualquier dirección que se mueva.
- **Anti-churn:** la guardia de re-encolado compara `coverage_actual` contra el `coverage_after` del último
  `atom_change`. Con instrumentos distintos a cada lado de la frontera de plan, esa comparación no significa nada
  y puede disparar re-completados espurios — que además, por ser append, engordan la página del alumno.
- **Evals:** la suite de reproducibilidad y validez habría que correrla **dos veces**, una por instrumento.

> **La diferenciación de plan va en qué se puede *hacer* con la medición, nunca en la medición.**

Ver `01-data-model.md` §12 I3 y `02-intelligence.md` §3.

---

## 4. Interacción con D7 (umbral de completitud)

D7 sigue **abierta** y **subió de prioridad** por este modelo de planes.

Con rúbrica discreta (~5 criterios, scoring `1 / 0.5 / 0`), el coverage cae en múltiplos gruesos y el umbral 95
equivale a **exigir 100**. Bajo el modelo anterior eso era un problema de **costo** (el loop corre a
`AGENT_MAX_ROUNDS` casi siempre). Ahora es la **superficie de producto del free tier**:

- El alumno ve una **pared de rojo** — casi todo átomo marcado incompleto.
- Dos lecturas posibles, "necesito esto" o "esto está amañado", y no controlamos cuál.
- Peor: el número **deja de informar**. Sin gradiente no orienta sobre qué arreglar primero, que es exactamente el
  valor que el free tier promete.

⇒ Refuerza la **opción 3 de `01-data-model.md` §11** (rúbrica más granular / más criterios / pesos), y baja el
atractivo de simplemente mover la constante. En free el coverage tiene que **informar**, no solo ser un gate.

**Sin acción hasta decisión del usuario.** `COVERAGE_THRESHOLD` sigue en 95.

---

## 5. Ciclo del crédito y entitlement

El ledger de D3 no cambia: `credit_transaction` append-only con `hold → commit | release`, ligados por
`hold_group_id`, con `UNIQUE(idempotency_key)`. Lo que se define acá es **dónde entra la entitlement** y **cuánto
se cobra**.

**Precio fijo por átomo, sin prorrateo.** El crédito es una unidad de **producto**, no un passthrough de COGS.
Prorratear por tokens consumidos complica el ledger y le quita previsibilidad al alumno. Los tokens de
`agent_step` se usan **offline, para recalibrar el precio del crédito**, no por run.

**El `hold` se dimensiona al peor caso** (`AGENT_MAX_ROUNDS` × costo/ronda), porque se reserva antes de saber
cuántas rondas hará el loop.

> ⚠️ **El `hold` actual está sub-dimensionado.** La verificación de fidelidad pasó a correr **por ronda** (antes
> era un pase único post-loop), así que la ronda tiene 3 llamadas y no 2 — del orden de **+40–50%** por átomo.
> Re-dimensionar **antes** de fijar el precio en créditos. Ver `02-intelligence.md` §11.5.

**El `commit` cruza dos jobs.** `hold` en la tx del `INSERT job` del `complete_atom`; `commit` cuando el
**writeback** queda `applied`. Por eso `hold_group_id` viaja en el `job.payload` del writeback, y un flush
commitea **N** hold_groups (uno por `atom_change`).

**La entitlement se chequea UNA sola vez, y el `hold` es el recibo.** Chequeo de `plan.can_complete` **antes** del
`hold`, en la misma transacción. **No** se re-chequea en el writeback: si el `hold` existe, la entitlement ya fue
verificada, y re-chequear al flush le tomaría los créditos a un alumno que downgradeó mid-flight sin entregarle
nada. **Un downgrade honra el trabajo en vuelo.** (Invariante I1 en `01-data-model.md` §12.)

**Pago: Mercado Pago** (D6). `invoice.provider_ref` = `payment.id`; estado por **webhook** idempotente
(approved→paid, rejected→failed, refunded→refunded, pending→open); acredita vía `credit_transaction kind='topup'`.

---

## 6. Abierto

| # | Pregunta | Bloquea |
|---|---|---|
| 1 | ¿Cap de materias importadas en free? | palanca secundaria de costo (§2) |
| 2 | ¿Completados de prueba en free? Si sí, ¿cómo se distinguen en el ledger (`kind='adjust'`)? | schema de metering |
| 3 | **¿Se recalcula el precio en créditos por átomo?** Debe: +40–50% por la verificación per-ronda | fijar precios · §5 |
| 4 | ¿El free tier ve el **contenido generado** o solo el hueco? Si viera el contenido, lo que se vende es solo el writeback — modelo distinto | define el producto |
| 5 | **D7** — umbral / granularidad de la rúbrica | §4 |
| 6 | Tiers concretos: cuántos planes, cuántos créditos, a qué precio, en qué moneda (MP suele operar en ARS) | `plan` seed |

**Las columnas de metering del free tier (caps) no se añaden al schema hasta responder 1 y 2.** No inventar
columnas antes de la decisión.
