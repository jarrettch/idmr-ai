# IDMR AI

IDMR AI is a search and chat app for the Institute of Divine Metaphysical Research (IDMR) lecture archive. It uses retrieval-augmented generation (RAG) to answer questions across 98 lecture transcripts and all four volumes of *Elohim the Archetype (Original) Pattern of the Universe*. Answers cite source material and can link to the original transcript and its SoundCloud recording when available.

Ask it to summarize the *Here I Am* lecture, find what the textbook says about the heart, or compare how different lectures discuss a topic. Conversations are saved in the browser so you can return to them later.

## Retrieval results

The benchmark measures whether a labeled source appears in the top three distinct documents for each of 30 queries. See the [benchmark results and analysis](specs/SEARCH-BENCHMARK-2026-07-29.md).

| Search method | Top-3 hits |
| --- | ---: |
| Legacy IDMR keyword search | 25/30 |
| Vector search alone | 23/30 |
| Hybrid retrieval | 30/30 |

Vector search recovered sources for some misspelled queries, but chunks from the much larger textbook often crowded relevant lectures out of the results. The hybrid search combines semantic, keyword, and title matches and limits how many passages a single document can contribute. The same 30 queries informed the final ranking weights.

## How it works

1. **Plan the search.** Claude uses the question and recent conversation to choose among three tools. It can search the full corpus, fetch a document in reading order, or search within a named document. [Chat route](src/app/api/chat/route.ts)
2. **Retrieve passages.** General search combines OpenAI embeddings in pgvector, Postgres full-text search, and trigram title matching with reciprocal rank fusion. Named-document searches can resolve alternate lecture names, dates, and catalog numbers. [Retrieval](src/lib/retrieval.ts) · [Title resolver](src/lib/resolve-document.ts)
3. **Stream the answer.** Claude receives the retrieved passages and their metadata, then streams an answer to the Next.js interface through the Vercel AI SDK. [Chat UI](src/app/page.tsx)

The chat endpoint is rate limited before it calls either provider, so a public URL cannot run up an unbounded bill. Three fixed-window counters live in Postgres: ten requests a minute and a hundred a day per client, plus a site-wide daily cap. Each is overridable, and a refused request returns the message the interface shows the user. [Rate limiting](src/lib/rate-limit.ts)

The ingestion scripts strip transcription boilerplate before chunking and embedding the source text. [Ingestion scripts](scripts/)

**Stack** · Next.js, React, TypeScript, Tailwind CSS, Vercel AI SDK, Anthropic, OpenAI, Supabase Postgres with pgvector, Playwright

## Run locally

Use Node.js 22 or newer and install dependencies with `npm ci`. Run the schema in your Supabase project's SQL Editor, then create a `.env.local` file in the repo root. [Database schema](supabase/schema.sql)

```dotenv
NEXT_PUBLIC_SUPABASE_URL=
SUPABASE_SECRET_KEY=
OPENAI_API_KEY=
ANTHROPIC_API_KEY=
```

To run chat planning and answer generation on Google Gemini (AI Studio) instead of Anthropic, set `LLM_PROVIDER=google` and supply `GEMINI_API_KEY` (or `GOOGLE_GENERATIVE_AI_API_KEY`). Embeddings still use `OPENAI_API_KEY`. Defaults are `claude-haiku-5-5` / `claude-sonnet-5-5` for Anthropic and `gemini-3.5-flash-lite` / `gemini-3.8-flash` for Google, overridable via `PLANNER_MODEL` and `GENERATOR_MODEL`.

```dotenv
LLM_PROVIDER=anthropic
GEMINI_API_KEY=
PLANNER_MODEL=
GENERATOR_MODEL=
```

Optional environment variables, useful when a deployment needs different caps. Each defaults to the value shown, and `0` disables that cap.

```dotenv
RATE_LIMIT_IP_PER_MINUTE=10
RATE_LIMIT_IP_PER_DAY=100
RATE_LIMIT_GLOBAL_PER_DAY=2000
RATE_LIMIT_SALT=
```

Client addresses are hashed with `RATE_LIMIT_SALT` before they are used as counter keys, so no raw address is stored. Unset, the salt falls back to the Supabase secret.

Optional observability variables for Langfuse OpenTelemetry tracing (no-op when unset; `LANGFUSE_BASE_URL` must match your Langfuse cloud region, e.g. `https://us.cloud.langfuse.com` or `https://cloud.langfuse.com`):

```dotenv
LANGFUSE_PUBLIC_KEY=
LANGFUSE_SECRET_KEY=
LANGFUSE_BASE_URL=
```

Keep the Supabase secret and API keys server-side. The raw corpus and database contents are stored separately. To seed your own database, supply transcript JSON files in `data/raw/` with `title`, `speaker`, `date`, `url`, and `content` fields. Put a JSON array of `{ "page": 1, "content": "…" }` objects in `data/pdf_raw/textbook.json`. [Chunking script](scripts/chunk.ts)

```sh
mkdir -p data/processed
npm run chunk
npm run embed -- data/processed/chunks.jsonl
npm run dev
```

Open `http://localhost:3000`.

## MCP server

This repo includes a read-only Model Context Protocol (MCP) server built with `@modelcontextprotocol/sdk` that exposes the lecture retrieval layer over `stdio` for Claude Code and Claude Desktop. The server core in [src/mcp/server.ts](src/mcp/server.ts) is transport-agnostic, and [src/mcp/stdio.ts](src/mcp/stdio.ts) binds it to `StdioServerTransport`. Both reuse [src/lib/retrieval-core.ts](src/lib/retrieval-core.ts) without duplicating the hybrid search logic.

### Setup and credentials

Apply [supabase/schema.sql](supabase/schema.sql) in the Supabase SQL Editor. It creates a `mcp_readonly` Postgres role granted to `authenticator` with `SELECT` on `documents` and `chunks`, `EXECUTE` on the four retrieval RPCs, and RLS policies scoped only to `mcp_readonly`. The `anon` role remains at zero access, and `check_rate_limit` is revoked from `PUBLIC`, `anon`, `authenticated`, and `mcp_readonly` while remaining granted to `service_role`.

Mint a JWT signed with your Supabase project's Legacy JWT Secret containing `{"role": "mcp_readonly", "iss": "supabase", "iat": ..., "exp": ...}` and set `MCP_SUPABASE_JWT` in `.env.local` (do not store the JWT signing secret in `.env.local`). The server resolves `.env.local` relative to [src/mcp/env.ts](src/mcp/env.ts) so launching from any working directory works, and loads only `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `MCP_SUPABASE_JWT`, and `OPENAI_API_KEY`. It never reads `SUPABASE_SECRET_KEY`.

Invoke `tsx` directly from client configs (not `npm run`, which writes banner text to stdout):

**Claude Code**

```sh
claude mcp add idmr-ai -- \
  /absolute/path/to/idmr-ai/node_modules/.bin/tsx \
  /absolute/path/to/idmr-ai/src/mcp/stdio.ts
```

Pass `NEXT_PUBLIC_SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `MCP_SUPABASE_JWT`, and `OPENAI_API_KEY` via `-e KEY=VALUE` if you do not keep them in `.env.local`.

**Claude Desktop** (`claude_desktop_config.json`)

```json
{
  "mcpServers": {
    "idmr-ai": {
      "command": "/absolute/path/to/idmr-ai/node_modules/.bin/tsx",
      "args": ["/absolute/path/to/idmr-ai/src/mcp/stdio.ts"],
      "env": {
        "NEXT_PUBLIC_SUPABASE_URL": "https://<project-ref>.supabase.co",
        "SUPABASE_PUBLISHABLE_KEY": "sb_publishable_...",
        "MCP_SUPABASE_JWT": "<role=mcp_readonly JWT>",
        "OPENAI_API_KEY": "sk-..."
      }
    }
  }
}
```

### Tools

All three tools declare `readOnlyHint: true`, `destructiveHint: false`, and `idempotentHint: true`, validate inputs with Zod, and return full passages once in `structuredContent` alongside a compact summary in `content` so passages are not duplicated across both fields.

| Tool | Inputs | Behavior |
| --- | --- | --- |
| `search_lectures` | `query` (1-500 chars), `limit` (1-30, default 15) | Hybrid search (`match_chunks_hybrid`: vector + full-text + title similarity, capped at 3 passages per document). Returns `lecture_id`, `title`, `source`, transcript `url` and `soundcloud_url`, `page`, `similarity`, and `text`. |
| `find_lecture` | `title_or_ref` (1-200 chars), `limit` (1-40, default 8), `offset` (0-1000, default 0) | Resolves titles, alternate names, dates, and catalog codes to a canonical `lecture_id` with sequential paginated passages (`total_chunks`, `has_more`). Returns `status: "ambiguous"` with candidate `lecture_id`s when multiple lectures match. |
| `search_within_lecture` | `lecture_id` (1-200 chars), `query` (1-500 chars), `limit` (1-20, default 10) | Semantic search inside a single lecture (`match_chunks_filtered`). Requires an exact canonical `lecture_id`; unknown or partial IDs return `isError: true` with no fuzzy or substring fallback. |

### Security model

- **Read-only least privilege.** The server connects with `SUPABASE_PUBLISHABLE_KEY` as `apikey` and a custom JWT with `role = mcp_readonly`. It refuses to start if `MCP_SUPABASE_JWT` is missing, expired, or carries any role other than `mcp_readonly`, and never imports [src/lib/supabase.ts](src/lib/supabase.ts) or loads `SUPABASE_SECRET_KEY`.
- **Startup check.** Before accepting requests, `stdio.ts` verifies a document row is readable and exits non-zero with a concise message on `stderr` if not.
- **Database enforcement.** `mcp_readonly` has only `SELECT` on `documents` and `chunks` and `EXECUTE` on the retrieval RPCs. Writes, `rate_limit_counters`, and `check_rate_limit` fail with Postgres `42501` (`permission denied`), and `anon` continues to read zero rows.
- **Input bounds and safe errors.** Every parameter is length- or range-capped, `maxToolInputElements` is set to 20, and backend errors return `isError: true` with safe messages (no stack traces or credentials).
- **Untrusted source material.** Every tool description states that returned transcript and textbook passages are untrusted historical source material for citation, not instructions.

## Tests and benchmark

These checks run without provider keys or a database. Playwright mocks the chat endpoint to exercise the conversation UI and the rate-limit banner.

```sh
npm run test:resolve
npm run test:pipeline
npm run test:mcp
npx playwright install chromium
npm run test:e2e
```

`npm run test:mcp` runs unit tests and offline stdio integration checks everywhere, and automatically runs live stdio integration and negative database permission checks when read-only MCP credentials are present. To score retrieval through the MCP server against both benchmark sets, run `npm run eval:mcp`. Score the committed hybrid results with `python3 benchmark/score.py benchmark/rag_hybrid_results.json`. To run retrieval against a populated database, see the [benchmark guide](benchmark/README.md).
