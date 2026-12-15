# LLMOps, CI retrieval gate, and production tracing spec

**Date:** 2026-12-10
**Status:** Ready for implementation

## Goal

Add reproducible retrieval regression checks in CI, production latency and cost observability in Langfuse, and an on-demand end-to-end answer evaluation covering the full three-tool agent. Keep recurring hosting cost at $0/month and keep LLM API eval spend to pennies per manual run.

## Non-goals

- Do not retune `match_chunks_hybrid` RRF weights on the new held-out queries.
- Do not gate pull requests on LLM-as-judge scores (judge variance causes flaky builds).
- Do not add user auth or server-side chat persistence (tracked separately in `specs/TODO.md`).
- Do not draft resume bullets or case-study claims until real measurements exist.

## Phase 1: Held-out retrieval dataset

`benchmark/benchmark.json` (30 queries) was used to choose the final `weight_title = 1.0` parameter in `match_chunks_hybrid`. That makes 30/30 a regression floor, not proof that hybrid retrieval generalizes.

Create `benchmark/heldout.json` with 15 new labeled queries matching the existing three buckets:

- 5 exact-title lookups (Bucket A)
- 5 paraphrase or typo lookups (Bucket B)
- 5 conceptual questions (Bucket C)

Selection and reporting rules:

- Pull ground-truth lectures from the 98-transcript archive that are not already tested in `benchmark/benchmark.json` (the textbook may appear where it is genuinely a primary source).
- Label ground truth from the corpus before running retrieval.
- Run the shipped `match_chunks_hybrid` once against `benchmark/heldout.json`, record the score untouched, and lock that score as the regression floor.
- **No silent leakage:** If a held-out miss is later fixed by tuning retrieval, move that query out of `heldout.json` into the tuning set and write a fresh replacement held-out query.
- **Count reporting:** Report held-out scores as raw fractions (`X/15`, and `X/5` per bucket), not percentages, because a single query shifts the rate by nearly 7 points.
- **Query provenance:** Tag each held-out entry with `"origin": "user"` (real question asked by a user) or `"origin": "authored"` (written from the corpus). Once Phase 4 ships, capture real user queries from Langfuse to build a second held-out set from organic traffic.
- **Textbook page-level check:** Because *Elohim the Archetype* is a single 456-page document, document-title matching alone is lenient. Rather than listing every page that contains a common keyword, only specific passage queries carry `expectedPages` (starting with the real user's ministering-spirits query: PDF page 52 = `Volume I p.28`, distinct from PDF page 286 = `Volume III p.54`). `eval-retrieval.ts` checks page matches within the **top 3 chunks only** and reports an informational `TEXTBOOK PAGES (top3)` score while keeping the document-level score as the CI gate.
- **Deferred product feature:** Volume-filtered textbook search (a real user asked for "Volume I of the Archetype") is logged as future work and deliberately deferred until after the baseline and CI gate land.

### Phase 1 blind baseline (2026-12-11)

Ran shipped `match_chunks_hybrid` once against `benchmark/heldout.json` with cached `text-embedding-3-small` vectors and no weight changes:

| Dataset | A: exact-title | B: paraphrase/typo | C: conceptual | Total |
| --- | ---: | ---: | ---: | ---: |
| Tuning (`benchmark.json`) | 10/10 | 10/10 | 10/10 | **30/30** |
| Held-out (`heldout.json`) | 5/5 | 5/5 | 4/5 | **14/15** |

Single held-out miss: `"what does dr. kinley say about ministering spirits in volume I of the archetype?"` (expected `Elohim the Archetype`, got `Gospel of the Kingdom ... | I Heard a Voice from Heaven ... | Satanic Spirits in Ministers`). In a 79-character question, trigram title similarity against the full textbook title falls below `title_threshold = 0.25`, while `"spirits"` and `"ministering"` match `Satanic Spirits in Ministers` lexically. In production, the three-tool planner is responsible for routing `"volume I of the archetype"` to `search_within_document`, which Phase 5 tests directly.

Regression gate locked at `>= 30/30` (tuning) and `>= 14/15` (held-out). Secondary top-3 textbook page-level check scored `0/1` on the Volume I p.28 user query (raw `searchByContent` returned zero textbook chunks).

## Phase 2: Cached embeddings and unified TypeScript eval runner

Currently `benchmark/run_rag.ts` embeds all 30 queries live via OpenAI on every run and `benchmark/score.py` scores them in Python.

Changes:

1. **Optional precomputed embedding and strict error mode in `src/lib/retrieval.ts`.**
   Allow `searchByContent(query, options?: { embedding?: number[]; throwOnError?: boolean })` to skip `getEmbedding(query)` when a cached vector is supplied, and throw on Supabase/network errors when called from the eval harness (production callers keep graceful `[]` fallback). The Supabase RPC (`match_chunks_hybrid`) and mapping path stay identical to production.
   Note: `searchWithinDocument` (`src/lib/retrieval.ts:167`) still embeds queries live. The retrieval CI gate does not call it, so leaving it uncached in Phase 2 is intentional. The Phase 5 answer eval exercises all three tools and therefore requires `OPENAI_API_KEY` locally.
2. **Committed embedding cache (`benchmark/embeddings-cache.json`).**
   Store `{ model: "text-embedding-3-small", embeddings: Record<string, number[]> }` for all queries in `benchmark.json` and `heldout.json`. Add `npm run eval:cache-embeddings` (`benchmark/cache-embeddings.ts`) to embed only missing queries locally when the query sets change.
3. **Single TypeScript runner (`benchmark/eval-retrieval.ts`, script `npm run eval:retrieval`).**
   Port the 47 lines of scoring logic from `benchmark/score.py` into TypeScript so CI needs only Node and `tsx`:
   - Reads `benchmark/benchmark.json`, `benchmark/heldout.json`, and `benchmark/embeddings-cache.json`.
   - Fails immediately if any query lacks a cached embedding (unless `--live-embed` is passed locally), guaranteeing CI never calls OpenAI and does not need `OPENAI_API_KEY`.
   - Reports per-bucket and total top-3 hit rates as `X/N` for both sets, plus actual top-3 titles for any miss.
   - Passes a 15-second `AbortSignal.timeout(15_000)` per RPC attempt and retries transient network or RPC errors up to 3 attempts with exponential backoff (`500ms`, `1500ms`). Persistent errors are reported as `ERROR` (infrastructure failure) rather than retrieval misses, while still failing the run.
   - Exits non-zero if any query errors after retries, tuning drops below `30/30`, or held-out drops below `14/15`.
4. Keep `benchmark/rag_results.json` and `benchmark/old_results.json` untouched as historical baselines.

## Phase 3: GitHub Actions CI gate

Add `.github/workflows/ci.yml` running on Node 22 on `pull_request` (branches: `main`), `push` to `main`, and `workflow_dispatch`, with `timeout-minutes: 10` per job.

- **Always-on checks (`checks` job, no secrets required, safe on fork PRs):**
  - `npm run test:pipeline`
  - `npm run test:resolve`
  - `npx next typegen && npx tsc --noEmit`
  - `npm run test:e2e` (Playwright mocks `/api/chat`; runs on every PR so UI and rate-limit regressions are caught before merge)
  - Note: `npm run aliases:check` reads gitignored `data/raw/`, so it runs locally only.
- **Live retrieval gate (`retrieval-eval` job, same-repo PRs, `main` pushes, and manual runs only):**
  - `npm run eval:retrieval` using `NEXT_PUBLIC_SUPABASE_URL` and `SUPABASE_SECRET_KEY`.
  - **Secret protection:** `SUPABASE_SECRET_KEY` bypasses RLS (which is required because `supabase/schema.sql` enables RLS with zero policies on `documents` and `chunks`) and has write capability. The workflow uses only `pull_request` (never `pull_request_target`) and explicitly guards the job on same-repo PRs (`github.event.pull_request.head.repo.full_name == github.repository`), so forked PRs skip the secret-bearing job cleanly.
  - Zero OpenAI or Anthropic keys are stored for PR CI.

## Phase 4: Production Langfuse tracing

Instrument `src/app/api/chat/route.ts` with OpenTelemetry exporting to Langfuse's free Hobby plan (50,000 observations/month, 30-day retention, $0/month).

Changes:

1. **Dependencies:** `@langfuse/otel`, `@langfuse/tracing`, `@opentelemetry/sdk-trace-node@2.12.1`, `@opentelemetry/api@1.9.0` (`NodeTracerProvider` avoids heavy auto-instrumentations and matches `ai@6.0.59`'s `@opentelemetry/api@1.9.0` peer range without `--legacy-peer-deps`).
2. **Environment variables (optional; tracing is a no-op when unset):**
   `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`, `LANGFUSE_BASE_URL` (must match the chosen Langfuse cloud region, US vs. EU).
3. **`src/lib/tracing.ts` and `src/instrumentation.ts`:**
   `src/instrumentation.ts` calls `initTracing()` when `NEXT_RUNTIME === "nodejs"`. `src/lib/tracing.ts` stores the singleton `LangfuseSpanProcessor` on `globalThis` so `instrumentation.ts` and route handlers share one instance across Next.js chunks and dev reloads, and stays a no-op when Langfuse keys are unset.
4. **Trace structure in `src/app/api/chat/route.ts`:**
   Group each `POST /api/chat` turn under one parent span containing:
   - `planner` span (`generateText` on `claude-haiku-5-5` with `experimental_telemetry`)
   - `retrieval` span (tool names chosen, query/title inputs, chunk count returned, fallback flag, duration)
   - `generator` span (`streamText` on `claude-sonnet-5-5` with `experimental_telemetry`)
5. **Serverless flush:**
   Call `after(async () => { await langfuseSpanProcessor?.forceFlush(); })` from `next/server` so Vercel does not drop buffered spans when the stream closes.
6. **Cost table verification:**
   Langfuse computes dollar cost from its own model price table, which may not include `claude-haiku-5-5` or `claude-sonnet-5-5` yet. Verify the first captured trace; if cost shows `$0`, configure custom model pricing in Langfuse settings (`$0.10/$0.50` per MTok for Haiku 5.5, `$2/$10` per MTok for Sonnet 5.5) before recording any cost-per-query metrics.
7. **Privacy and retention:**
   - Never attach raw client IPs to traces (consistent with hashed IP keys in `src/lib/rate-limit.ts`).
   - Traces send user questions, retrieved snippets, and model answers to Langfuse (third-party processor, 30-day retention on Hobby). Note this explicitly in any future privacy policy once user accounts are added.

Metrics captured in Langfuse: planner vs. retrieval vs. generator latency (p50/p95), tokens per turn, and cost per query.

## Phase 5: On-demand end-to-end answer eval and LLM-as-judge

Closes finding #4 in `specs/SEARCH-BENCHMARK-2026-07-29.md` by testing the full three-tool agent (`planner -> retrieval -> generator`) rather than raw `searchByContent` alone.

**Execution model and rate-limiter handling:**
`POST /api/chat` enforces a 10 requests/minute per-IP rate limit via `checkRateLimit` (`src/lib/rate-limit.ts`), which would refuse a 15-query HTTP eval run partway through and pollute production counters. Extract the planner, retrieval, and prompt-building pipeline into a shared module (`src/lib/chat-pipeline.ts`) used by both `route.ts` (after `checkRateLimit`) and `benchmark/eval-answers.ts` (called in-process, bypassing the HTTP rate limiter and returning structured `toolCalls`, `chunks`, and `answer` directly).

**Trigger:** Manual only (`npm run eval:answers` locally, plus an optional manual `workflow_dispatch` workflow in `.github/workflows/eval-answers.yml`). No weekly schedule and never a PR merge gate. Requires `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_SECRET_KEY`, `ANTHROPIC_API_KEY`, and `OPENAI_API_KEY` (since live queries hit `getEmbedding` via `searchByContent` and `searchWithinDocument`).

Eval slice: 15 queries covering held-out conceptual questions, named-document summaries (`search_by_title`), within-document questions (`search_within_document`), at least two transcripts with SoundCloud links, and at least two textbook queries.

Two scoring layers per query:

1. **Deterministic assertions ($0, pass/fail):**
   - **Valid transcript URLs:** Every markdown link in the answer matches a `url` or `soundcloud_url` present in the retrieved chunks for that turn.
   - **No invented SoundCloud links:** A "Listen on SoundCloud" link appears only when a retrieved chunk for that turn has a non-null `soundcloud_url`.
   - **No textbook URLs:** Textbook citations do not fabricate an `idmr.net` link.
   - **Printed textbook page accuracy (query #11):** For `"what does dr. kinley say about ministering spirits in volume I of the archetype?"`, require citing printed `Volume I, page 28` (accepting standard variants like `Vol. 1, p. 28`) and fail if the answer cites PDF `page 52` or the `Volume III` (`page 54`) passage instead.
   - **Context recall:** At least one ground-truth document appears in the chunks retrieved across all planner tool calls.
2. **LLM-as-judge (Claude Haiku 5.5, structured JSON output via Zod, pennies per run):**
   - **Faithfulness (1 to 5):** Are factual claims grounded in the retrieved passages without unsupported additions?
   - **Answer relevance (1 to 5):** Does the response answer the user's question directly?

**Judge calibration:**
Hand-score all 15 generated answers once on the same rubric and record agreement rate against Haiku 5.5 (exact or within-1-point agreement, plus pass/fail agreement at threshold `>= 4`). Report the human-vs-judge agreement alongside the eval scores so the judge is calibrated rather than taken on faith.

Log each eval run and its deterministic + judge scores to Langfuse under a tagged run ID when Langfuse env vars are present.

## Phase 6: Writeup, Loom, and resume updates

Only after Phases 1 through 5 produce recorded numbers:

- Record final numbers (`X/30` tuning, `X/15` held-out, deterministic citation pass rate, human-calibrated judge scores, p50/p95 latency, cost per query) in this spec and `README.md`.
- Write one plain-language engineering post covering the hybrid RRF jump (`23/30` to `30/30`), honest held-out evaluation, and production tracing/eval design.
- Record a 3-minute Loom walkthrough.
- Update `Resumes Dev/master.yaml` from the measured numbers only.

## Resolved decisions

1. **Playwright in PR CI:** Run `npm run test:e2e` on every PR.
2. **Answer eval trigger:** Manual only (local script + `workflow_dispatch`), run when prompts, models, or retrieval change.
3. **Langfuse setup:** Implement behind optional env vars first; verify region-specific `LANGFUSE_BASE_URL` and model price table on first live trace.
