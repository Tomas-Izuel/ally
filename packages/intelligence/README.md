# @ally/intelligence

AWS Bedrock integration for the ally monorepo: RAG and embeddings. Talks to
Bedrock via the native `@aws-sdk/client-bedrock-runtime` (Converse /
ConverseStream), not the Vercel AI SDK — this connection is Bedrock-only by
design.

**Status:** scaffold only, sin implementación. No client, model wiring, or
retrieval logic exists yet (see `src/index.ts`).

## Layout

```
src/
  index.ts  # empty barrel — Bedrock client and RAG/embedding exports land here
```

## Deferred

- **Bedrock client.** Wiring `BedrockRuntimeClient` and the Converse /
  ConverseStream calls is a follow-up task.
- **Embeddings / RAG.** Model choice, embedding dimensions, and retrieval
  strategy are open questions for the **ai-advisor** — do not guess these
  when implementing.
- **Tests.** Test-first: `*.test.ts` files land alongside the implementation
  (mocking the Bedrock client for deterministic, offline tests), not before.
  Run with `bun test` once they exist.
