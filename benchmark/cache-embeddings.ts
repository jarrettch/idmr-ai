import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { config } from "dotenv";

config({ path: ".env.local" });

interface BenchmarkQuery {
  bucket: string;
  query: string;
  truth: string[];
}

interface EmbeddingCache {
  model: string;
  embeddings: Record<string, number[]>;
}

const MODEL = "text-embedding-3-small";
const CACHE_PATH = "benchmark/embeddings-cache.json";
const DATASET_PATHS = ["benchmark/benchmark.json", "benchmark/heldout.json"];

function loadQueries(): string[] {
  const seen = new Set<string>();
  const queries: string[] = [];

  for (const path of DATASET_PATHS) {
    if (!existsSync(path)) continue;
    const rows = JSON.parse(readFileSync(path, "utf8")) as BenchmarkQuery[];
    for (const row of rows) {
      if (!seen.has(row.query)) {
        seen.add(row.query);
        queries.push(row.query);
      }
    }
  }
  return queries;
}

function loadExistingCache(): EmbeddingCache {
  if (!existsSync(CACHE_PATH)) {
    return { model: MODEL, embeddings: {} };
  }
  const parsed = JSON.parse(readFileSync(CACHE_PATH, "utf8")) as EmbeddingCache;
  if (parsed.model !== MODEL) {
    console.warn(
      `Cache model mismatch (${parsed.model} !== ${MODEL}); rebuilding cache.`
    );
    return { model: MODEL, embeddings: {} };
  }
  return parsed;
}

async function main(): Promise<void> {
  const force = process.argv.includes("--force");
  const queries = loadQueries();
  const existing = force ? { model: MODEL, embeddings: {} } : loadExistingCache();

  const missing = queries.filter((q) => !Array.isArray(existing.embeddings[q]));
  const activeSet = new Set(queries);
  const prunedCount = Object.keys(existing.embeddings).filter(
    (q) => !activeSet.has(q)
  ).length;

  if (missing.length === 0 && prunedCount === 0) {
    console.log(`All ${queries.length} benchmark queries are already cached.`);
    return;
  }

  const nextEmbeddings: Record<string, number[]> = {};
  for (const q of queries) {
    if (Array.isArray(existing.embeddings[q])) {
      nextEmbeddings[q] = existing.embeddings[q];
    }
  }

  if (missing.length > 0) {
    if (!process.env.OPENAI_API_KEY) {
      throw new Error(
        `Missing OPENAI_API_KEY to embed ${missing.length} uncached queries.`
      );
    }
    const { getEmbeddings } = await import("../src/lib/embeddings");
    console.log(`Embedding ${missing.length} uncached queries with ${MODEL}...`);
    const { embeddings } = await getEmbeddings(missing, { maxRetries: 2 });
    if (embeddings.length !== missing.length) {
      throw new Error(
        `Expected ${missing.length} embeddings, received ${embeddings.length}.`
      );
    }
    for (let i = 0; i < missing.length; i++) {
      nextEmbeddings[missing[i]] = embeddings[i];
    }
  }

  const sortedEmbeddings: Record<string, number[]> = {};
  for (const key of Object.keys(nextEmbeddings).sort()) {
    sortedEmbeddings[key] = nextEmbeddings[key];
  }

  const output: EmbeddingCache = {
    model: MODEL,
    embeddings: sortedEmbeddings,
  };
  writeFileSync(CACHE_PATH, `${JSON.stringify(output)}\n`);

  console.log(
    `Wrote ${Object.keys(sortedEmbeddings).length} embeddings to ${CACHE_PATH}` +
      ` (${missing.length} added, ${prunedCount} pruned).`
  );
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
