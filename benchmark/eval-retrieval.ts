import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { config } from "dotenv";
import {
  DEFAULT_HELDOUT_MIN,
  DEFAULT_TUNING_MIN,
  HELDOUT_PATH,
  MAX_RETRIES,
  TUNING_PATH,
  loadDataset,
  parseNumberFlag,
  parseStringFlag,
  printScore,
  scoreDataset,
} from "./scoring";

config({ path: ".env.local" });

interface EmbeddingCache {
  model: string;
  embeddings: Record<string, number[]>;
}

const CACHE_PATH = "benchmark/embeddings-cache.json";
const RPC_TIMEOUT_MS = 15_000;

function loadCache(): EmbeddingCache {
  if (!existsSync(CACHE_PATH)) {
    throw new Error(
      `Missing ${CACHE_PATH}. Run "npm run eval:cache-embeddings" locally first.`
    );
  }
  return JSON.parse(readFileSync(CACHE_PATH, "utf8")) as EmbeddingCache;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const liveEmbed = args.includes("--live-embed");
  const noGate = args.includes("--no-gate");
  const tuningMin = parseNumberFlag(args, "--tuning-min", DEFAULT_TUNING_MIN);
  const heldoutMin = parseNumberFlag(args, "--heldout-min", DEFAULT_HELDOUT_MIN);
  const jsonOut = parseStringFlag(args, "--json");

  if (!process.env.NEXT_PUBLIC_SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) {
    throw new Error(
      "Retrieval eval requires NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY."
    );
  }
  if (liveEmbed && !process.env.OPENAI_API_KEY) {
    throw new Error("--live-embed requires OPENAI_API_KEY.");
  }

  const tuningQueries = loadDataset(TUNING_PATH);
  const heldoutQueries = loadDataset(HELDOUT_PATH);
  const cache = liveEmbed ? null : loadCache();

  if (cache) {
    const missing = [...tuningQueries, ...heldoutQueries]
      .map((q) => q.query)
      .filter((q) => !Array.isArray(cache.embeddings[q]));
    if (missing.length > 0) {
      throw new Error(
        `Missing cached embeddings for ${missing.length} queries:\n` +
          missing.map((q) => `  - ${q}`).join("\n") +
          `\nRun "npm run eval:cache-embeddings" locally and commit ${CACHE_PATH}.`
      );
    }
  }

  const { searchByContent } = await import("../src/lib/retrieval");

  const runQuery = (item: { query: string }) => {
    const embedding = cache?.embeddings[item.query];
    if (cache && !Array.isArray(embedding)) {
      throw new Error(
        `Missing cached embedding for "${item.query}". Run "npm run eval:cache-embeddings".`
      );
    }
    return searchByContent(item.query, {
      ...(embedding ? { embedding } : {}),
      throwOnError: true,
      timeoutMs: RPC_TIMEOUT_MS,
    });
  };

  const tuningScore = await scoreDataset(
    "Tuning set (benchmark.json)",
    tuningQueries,
    runQuery
  );
  const heldoutScore = await scoreDataset(
    "Held-out set (heldout.json)",
    heldoutQueries,
    runQuery
  );

  printScore(tuningScore, tuningMin);
  printScore(heldoutScore, heldoutMin);

  if (jsonOut) {
    writeFileSync(
      jsonOut,
      `${JSON.stringify({ tuning: tuningScore, heldout: heldoutScore }, null, 2)}\n`
    );
    console.log(`\nWrote detailed results to ${jsonOut}`);
  }

  if (noGate) return;

  const totalErrors = tuningScore.errors + heldoutScore.errors;
  if (totalErrors > 0) {
    console.error(
      `\nRetrieval gate FAILED (infrastructure error): ${totalErrors} query error(s) after ${MAX_RETRIES} attempts. Re-run to separate Supabase/network issues from retrieval regressions.`
    );
    process.exit(1);
  }

  const failures: string[] = [];
  if (tuningScore.hits < tuningMin) {
    failures.push(
      `Tuning set regressed: ${tuningScore.hits}/${tuningScore.total} < ${tuningMin}/${tuningScore.total}`
    );
  }
  if (heldoutScore.hits < heldoutMin) {
    failures.push(
      `Held-out set regressed: ${heldoutScore.hits}/${heldoutScore.total} < ${heldoutMin}/${heldoutScore.total}`
    );
  }

  if (failures.length > 0) {
    console.error("\nRetrieval gate FAILED:");
    for (const msg of failures) console.error(`  - ${msg}`);
    process.exit(1);
  }

  console.log("\nRetrieval gate PASSED.");
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
