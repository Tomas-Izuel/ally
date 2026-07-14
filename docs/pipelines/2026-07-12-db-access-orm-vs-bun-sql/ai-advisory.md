# AI Advisory — Embedding model + pgvector metric/index for the first `packages/db` table

**Date:** 2026-07-12
**Requested by:** architecture pipeline `2026-07-12-db-access-orm-vs-bun-sql` (open question #2 in `00-architecture.md`)
**Scope:** Fix `vector(N)` dimensions and the Drizzle/pgvector index op class so the embeddings table can be built. Advisory only — no code.
**Method:** All concrete numbers below were verified on 2026-07-12 against fetched sources (AWS Bedrock docs, the pgvector README, pricing trackers) and the live Bedrock model list in this AWS account (`445363793757`, `us-east-1`, via `bedrock_list_foundation_models`). Where a number could not be verified, that is said explicitly.

---

## 1. Context / problem

The first real table in `packages/db` is the pgvector embeddings table for RAG retrieval over ingested documents (Notion connectors, syllabus/subjects/bibliography — academic knowledge content). Two decisions gate the schema:

1. **Embedding model** → fixes the `vector(N)` column dimension.
2. **Distance metric + index** → fixes the index type and op class (e.g. HNSW + `vector_cosine_ops`).

There is no query flow yet; we are choosing a sound, reversible default, not tuning a hot path. Modus operandi: legible, reversible, no over-engineering.

---

## 2. What is actually available (verified)

Embedding models present in **this account, us-east-1** (Bedrock MCP `ListFoundationModels`, 2026-07-12):

| Model | Model ID | Modality |
|---|---|---|
| Amazon Titan Text Embeddings V2 | `amazon.titan-embed-text-v2:0` | text → embedding |
| Amazon Titan Embeddings G1 (v1) | `amazon.titan-embed-text-v1` | text → embedding (legacy) |
| Amazon Nova 2 Multimodal Embeddings | `amazon.nova-2-multimodal-embeddings-v1:0` | text/image/audio/video → embedding |
| Cohere Embed English v3 | `cohere.embed-english-v3` | text → embedding |
| Cohere Embed Multilingual v3 | `cohere.embed-multilingual-v3` | text → embedding |
| Cohere Embed v4 | `cohere.embed-v4:0` | text+image → embedding |
| (also) Cohere Rerank 3.5 | `cohere.rerank-v3-5:0` | reranking — relevant later, not for this table |

### Model spec sheet (all from fetched docs)

| | **Titan Text Embeddings V2** | **Cohere Embed v4** | **Cohere Embed v3 (Eng/Multi)** | **Nova 2 Multimodal Embeddings** |
|---|---|---|---|---|
| Dimensions | **1024 (default)**, 512, 256 — configurable [1] | **1536 (default)**, 1024, 512, 256 — configurable [3] | 1024 fixed [4] | 3072, 1024, 384, 256 (Matryoshka) [5] |
| Max input | **8,192 tokens / 50,000 chars** [1] | ~128k tokens per document [3] | **512 tokens per text** (~2,048 chars) [4] | 8K tokens [5] |
| Multilingual | Optimized for English; 100+ languages in preview; cross-language queries "sub-optimal" [1] | Multilingual, multimodal (text+image, interleaved) [3] | Separate English / Multilingual models [4] | Up to 200 languages, text+image+video+audio [5] |
| Normalization | `normalize` flag, **defaults to `true`** [2] | Not stated in Bedrock docs; Cohere docs show cosine-similarity usage but do not state unit-norm — **unverified** [6] | Not stated — **unverified** | Not verified |
| Price (on-demand input) | **$0.02 / 1M tokens** [7][8] — could not be read off aws.amazon.com/bedrock/pricing directly (JS-tabbed page); triangulated via two independent trackers incl. Vercel AI Gateway's listed Bedrock price | **$0.12 / 1M tokens** [9] (trackers; AWS page not extractable) | **$0.0001 / 1K = $0.10 / 1M** — read directly from AWS pricing page [10] | $0.14 / 1M text tokens (search-result summary; not confirmed on AWS page — treat as approximate) [5] |
| RAG-specific features | "Optimized for text retrieval tasks"; RAG listed as primary use case [1] | `input_type: search_document` / `search_query` asymmetric embedding; int8/binary types [3] | Same `input_type` mechanism [4] | Cross-modal retrieval, MRL truncation [5] |

**Quality signal (honest limits):** I could not find a citable head-to-head MTEB retrieval score for Titan V2 vs Cohere v4 on the same benchmark. Directional signal from 2026 roundups: Cohere embed-v4 is ranked among the strongest commercial API embedders for retrieval; Titan V2 is described as competitive but less prominent in current leaderboards [11]. AWS's own launch material calls Titan V2 state-of-the-art for RAG but that is vendor marketing [12]. Treat "Cohere v4 likely somewhat better retrieval quality, Titan V2 good-enough and 6x cheaper" as the working assumption, and let the `__eval__` recall suite decide with real corpus data.

---

## 3. Options & trade-offs

### Option A — Titan Text Embeddings V2 @ 1024 dims (recommended)
- **For:** Cheapest by far ($0.02/1M — 6x under Cohere v4, 5x under Cohere v3). 8,192-token input comfortably covers paragraph/section chunks. First-party AWS: no extra model-access grant friction, stable on Bedrock since 2024. Returns **normalized vectors by default** [2], which makes the metric decision clean. 1024 dims sits well under pgvector's 2,000-dim index ceiling [13] — plain `vector(1024)`, no `halfvec` gymnastics.
- **Against:** English-optimized; multilingual is "preview" quality and cross-language retrieval is explicitly called sub-optimal [1]. No `input_type` query/document asymmetry. Probably not the top of the quality leaderboard.

### Option B — Cohere Embed v4 @ 1024 dims (runner-up)
- **For:** Likely the best retrieval quality available on Bedrock today [11]; proper multilingual; `search_document`/`search_query` asymmetry; Matryoshka dims (256–1536) so 1024 is a supported native size [3]; 128k-token docs (irrelevant for chunked RAG but nice); int8/binary types for future compression.
- **Against:** 6x the embedding cost; normalization behaviour not documented on Bedrock (would need an empirical check before choosing inner product); multimodal capability we don't need yet. Default 1536 dims is fine for indexing (<2000) but bigger rows for no proven gain on our corpus.

### Option C — Cohere Embed v3 — **not recommended**
512-token max input per text [4] forces very small chunks, and it costs 5x Titan V2 for a previous-generation model. Superseded by v4 on every axis.

### Option D — Nova 2 Multimodal Embeddings — **not now**
Newest and multimodal (text/image/video/audio, 200 languages) [5], but we have a text-RAG problem, its text pricing (~$0.14/1M per trackers) is the highest of the set, and 3072-dim default exceeds pgvector's 2,000-dim `vector` index limit (would need MRL truncation to 1024 or `halfvec`) [13]. Revisit if/when image/PDF-page retrieval becomes a requirement — and note Cohere v4 also covers the PDF-page-as-image case.

### Non-model pushback (small, but stated)
Embeddings alone won't carry an academic-content product: bibliographic queries ("find the reading list for subject X") are often better served by plain relational/lexical search. Keep the embeddings table for semantic retrieval, but do not funnel every lookup through it — hybrid (SQL/lexical + vector) should be the assumed end state. That's a later pipeline; it doesn't change this schema.

---

## 4. Recommendation

### Model: **Amazon Titan Text Embeddings V2, 1024 dimensions, `normalize: true` (the defaults)** — `amazon.titan-embed-text-v2:0`

Reasoning, in order of weight:
1. **Reversibility is the real requirement.** With no query flow and no eval baseline, paying 6x for unproven quality delta is the wrong trade. Switching models later = re-embed the corpus; at $0.02/1M, embedding even 1B tokens of corpus costs ~$20, and Cohere re-embedding the same would be ~$120 — both trivially affordable, so this choice is genuinely low-stakes *provided the schema doesn't hard-code the model* (see §5).
2. **1024 dims is the interoperability sweet spot**: native default for Titan V2, a supported native size for Cohere v4 and Nova (both offer 1024), and safely under pgvector's 2,000-dim index ceiling [13]. If we later switch models, the column dimension can stay — only the vectors change.
3. **Normalized-by-default output** [2] makes cosine/inner-product semantics unambiguous.
4. English-optimized fits the current corpus assumption. **Trigger to switch to Cohere Embed v4 @ 1024:** the eval suite shows recall below threshold on real data, or multilingual content becomes first-class.

### Metric + index: **cosine — HNSW with `vector_cosine_ops`**

- pgvector op classes: `vector_l2_ops` (`<->`), `vector_ip_ops` (`<#>`), `vector_cosine_ops` (`<=>`) [13].
- **HNSW over IVFFlat**: pgvector's own guidance — HNSW "has better query performance than IVFFlat (in terms of speed-recall tradeoff)" at the cost of slower builds/more memory, and needs no training data [13]. IVFFlat's `lists` parameter wants row-count knowledge we don't have; HNSW can be created on an empty table and stays correct as data grows. For a greenfield table, HNSW is strictly the lower-maintenance choice.
- **Why cosine and not inner product**: for normalized vectors the two produce identical rankings, and pgvector notes inner product is slightly faster for normalized embeddings [13]. But cosine is robust if any non-normalized vector ever lands in the table (e.g. a local Ollama model in dev via `packages/ai/ollama.ts`, or a future model whose normalization we can't verify — Cohere's docs don't state unit-norm [6]). Given "legible and safe over micro-optimized," take cosine; flipping to `vector_ip_ops` later is a single index rebuild, not a data migration.
- **Build params**: start at pgvector defaults — HNSW `m = 16`, `ef_construction = 64`; query-time `hnsw.ef_search` default 40 [13]. Do not tune before there is a measured recall/latency problem.

---

## 5. Concrete parameters for the backend agent

- **Column:** `vector('embedding', { dimensions: 1024 })` → SQL `vector(1024)`.
- **Index (Drizzle):** `index('...').using('hnsw', table.embedding.op('vector_cosine_ops'))` — emit as `CREATE INDEX ... USING hnsw (embedding vector_cosine_ops)` in the generated migration. Default `m`/`ef_construction` (16/64) — omit `WITH (...)` for now so defaults stay legible.
- **Query pattern:** order by `cosineDistance(table.embedding, query)` (`<=>`). Remember `<=>` is a *distance* (0 = identical); similarity = `1 - distance`.
- **Invoke params (`packages/ai/embed.ts`):** model `amazon.titan-embed-text-v2:0`, body `{ inputText, dimensions: 1024, normalize: true }` — pass both explicitly even though they're defaults, so the contract is visible in code [1][2].
- **Provenance columns — this is what makes the model choice reversible:** store alongside the vector at minimum `model` (text, e.g. `'amazon.titan-embed-text-v2:0'`) and `dimensions` (or fold into model tag). Never mix vectors from different models in one similarity query; filter on `model`. This also cleanly separates Ollama dev embeddings from Bedrock prod embeddings.
- **Chunking note:** AWS explicitly recommends segmenting into logical paragraphs/sections rather than using the full 8,192-token window [1]. Chunk size strategy is a later advisory; nothing in this schema constrains it.
- **NOT needed now:** `halfvec` (only relevant >2,000 dims [13]), binary embeddings, IVFFlat, ef tuning, provisioned throughput (embeddings are throttled by requests-per-minute, not TPM [1] — batch accordingly during ingest).

---

## 6. Risks & how to verify

1. **Retrieval quality vs Cohere v4 (main risk).** Unverified head-to-head; leaderboards lean Cohere [11]. *Verify:* once ingest exists, run the `__eval__` recall suite (recall@k on a labeled query set from real syllabus/bibliography content) with Titan V2; if below threshold, re-run with `cohere.embed-v4:0` @ 1024 — same column, same index, just re-embed and compare. Set the regression gate on whatever the winner scores.
2. **Cost at scale — negligible, verified.** $0.02/1M input tokens [7][8]. 100k documents x ~1k tokens ≈ $2 to embed; re-embedding on a model switch costs the same again. Query-side embedding cost is noise. The real Bedrock ceiling is the RPM quota [1], which affects ingest throughput, not money.
3. **Multilingual content arrives.** Titan V2 cross-language retrieval is documented as sub-optimal [1]. *Verify:* tag corpus language at ingest; if non-English share becomes material, that's the trigger for Cohere v4. Reversal = re-embed + one index rebuild; schema unchanged (1024 dims is native to both).
4. **Normalization drift.** If any writer path skips `normalize: true` or a dev model emits non-unit vectors, cosine still ranks correctly (that's why we chose it), but similarity *values* shift across models. The `model` column plus never-mix-models querying contains this.
5. **Pricing-page caveat.** aws.amazon.com/bedrock/pricing is JS-tabbed and would not yield Titan/v4 numbers to a direct fetch; Titan $0.02/1M and Cohere v4 $0.12/1M come from two independent trackers each [7][8][9], and Cohere v3 $0.0001/1K was read directly from the AWS page [10]. Before any at-scale batch ingest, confirm in the console/Cost Explorer.

---

## Sources (all fetched 2026-07-12)

1. AWS Bedrock user guide — Titan Text Embeddings models: https://docs.aws.amazon.com/bedrock/latest/userguide/titan-embedding-models.html (dims 1024/512/256, 8,192 tokens, languages, RPM throttling, chunking guidance)
2. AWS Bedrock user guide — Titan embed request params: https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-titan-embed-text.html (`normalize` default true, `dimensions`, `embeddingTypes`)
3. AWS Bedrock user guide — Cohere Embed v4 params: https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-embed-v4.html (output_dimension 256/512/1024/1536 default 1536, 128k tokens, input_type, embedding_types)
4. AWS Bedrock user guide — Cohere Embed v3 params: https://docs.aws.amazon.com/bedrock/latest/userguide/model-parameters-embed-v3.html (1024 dims fixed, 512-token max per text)
5. AWS News blog — Nova Multimodal Embeddings: https://aws.amazon.com/blogs/aws/amazon-nova-multimodal-embeddings-now-available-in-amazon-bedrock/ (dims 3072/1024/384/256, 8K context, 200 languages; pricing via search summary — approximate)
6. Cohere docs — Embeddings: https://docs.cohere.com/docs/embeddings (cosine usage shown; unit-normalization not stated — flagged unverified)
7. LLMReference — Titan V2 on Bedrock: https://www.llmreference.com/model/titan-text-embeddings-v2/aws-bedrock ($0.02/1M via Vercel AI Gateway listing)
8. Bifrost cost tracker — `amazon.titan-embed-text-v2:0`: https://www.getmaxim.ai/bifrost/llm-cost-calculator/provider/bedrock/model/amazon.titan-embed-text-v2-0 ($0.02/1M)
9. Bifrost / FutureAGI trackers — `cohere.embed-v4:0` on Bedrock: https://www.getmaxim.ai/bifrost/llm-cost-calculator/provider/bedrock/model/cohere.embed-v4-0 ($0.12/1M input)
10. AWS Bedrock pricing page (Cohere section, directly extracted): https://aws.amazon.com/bedrock/pricing/ (Embed 3 English/Multilingual $0.0001/1K)
11. 2026 embedding roundups/leaderboards (directional only): https://tensoria.fr/en/blog/embedding-models-2026-guide , https://awesomeagents.ai/leaderboards/embedding-model-leaderboard-mteb-march-2026/
12. AWS ML blog — Titan V2 launch: https://aws.amazon.com/blogs/machine-learning/get-started-with-amazon-titan-text-embeddings-v2-a-new-state-of-the-art-embeddings-model-on-amazon-bedrock/ (vendor claim, weighted accordingly)
13. pgvector README: https://github.com/pgvector/pgvector (op classes, HNSW vs IVFFlat guidance, defaults m=16 / ef_construction=64 / ef_search=40, 2,000-dim index ceiling, halfvec to 4,000, "use inner product for best performance" with normalized vectors)
14. Live account model availability: Bedrock MCP `ListFoundationModels`, account 445363793757, us-east-1, 2026-07-12.
