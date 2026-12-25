# Search benchmark

Scores the app's retrieval against the legacy idmr.net keyword search on the 30-query tuning set (`benchmark.json`) and tracks generalization on the 15-query held-out set (`heldout.json`). See `specs/SEARCH-BENCHMARK-2026-07-29.md` and `specs/LLMOPS-EVALS-2026-12-10.md` for results and analysis.

## Unified retrieval gate (cached embeddings, no OpenAI calls in CI)

```
npm run eval:cache-embeddings   # local only, when queries are added or changed
npm run eval:retrieval          # runs tuning (30) + held-out (15) against Supabase
npm run eval:mcp                # runs the same 45 queries through the MCP stdio server
```

`eval:retrieval` enforces `>= 30/30` on `benchmark.json` and `>= 14/15` on `heldout.json`, and prints an informational page-level hit rate for topic-specific textbook queries.

## Legacy scripts (kept for historical comparison)

Run from repo root:

1. `python3 benchmark/run_old_search.py`
2. `set -a && source .env.local && set +a && npx tsx benchmark/run_rag.ts`
3. `python3 benchmark/score.py`

Step 1 only needs re-running if the legacy site changes; `old_results.json` is
committed.

## Comparing a retrieval change

Both scripts take an optional path so a new configuration can be scored
without overwriting the committed baseline in `rag_results.json`:

```
npx tsx benchmark/run_rag.ts benchmark/rag_hybrid_results.json
python3 benchmark/score.py benchmark/rag_hybrid_results.json   # new
python3 benchmark/score.py                                     # baseline
```

`rag_results.json` is the frozen 23/30 raw-vector baseline from 2026-07-29.
Keep it that way so later changes stay comparable.
