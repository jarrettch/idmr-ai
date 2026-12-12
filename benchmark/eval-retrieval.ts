import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { config } from "dotenv";

config({ path: ".env.local" });

interface ExpectedPages {
  doc: string;
  pdf: number[];
  printed: string[];
}

interface BenchmarkQuery {
  bucket: string;
  origin?: "user" | "authored";
  query: string;
  truth: string[];
  expectedPages?: ExpectedPages;
}

interface EmbeddingCache {
  model: string;
  embeddings: Record<string, number[]>;
}

interface QueryResult {
  bucket: string;
  origin?: "user" | "authored";
  query: string;
  truth: string[];
  status: "hit" | "miss" | "error";
  error?: string;
  topDocs: string[];
  pageHit?: boolean;
  top3RetrievedPages?: number[];
  expectedPages?: ExpectedPages;
}

interface DatasetScore {
  name: string;
  total: number;
  hits: number;
  errors: number;
  pageChecked: number;
  pageHits: number;
  buckets: Record<string, { hits: number; errors: number; total: number }>;
  results: QueryResult[];
}

const CACHE_PATH = "benchmark/embeddings-cache.json";
const TUNING_PATH = "benchmark/benchmark.json";
const HELDOUT_PATH = "benchmark/heldout.json";

const DEFAULT_TUNING_MIN = 30;
// Locked from the first blind Phase 1 run on benchmark/heldout.json (2026-12-11: 14/15).
const DEFAULT_HELDOUT_MIN = 14;

const MAX_RETRIES = 3;
const RETRY_BASE_MS = 500;
const RPC_TIMEOUT_MS = 15_000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withRetry<T>(
  label: string,
  fn: () => Promise<T>,
  attempts = MAX_RETRIES
): Promise<T> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (attempt < attempts) {
        const delayMs = RETRY_BASE_MS * Math.pow(3, attempt - 1);
        const detail = err instanceof Error ? err.message : String(err);
        console.warn(
          `[retry ${attempt}/${attempts - 1}] "${label}" failed (${detail}); waiting ${delayMs}ms...`
        );
        await sleep(delayMs);
      }
    }
  }
  throw lastError;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&quot;/gi, '"')
    .replace(/&#0*39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&#(\d+);/g, (_, dec) => String.fromCharCode(Number(dec)))
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCharCode(parseInt(hex, 16))
    );
}

function normalize(value: string): string {
  return decodeHtmlEntities(value).toLowerCase();
}

function isTopKHit(titles: string[], truths: string[], k = 3): boolean {
  const top = titles.slice(0, k).map(normalize);
  return truths.some((truth) => {
    const needle = normalize(truth);
    return top.some((title) => title.includes(needle));
  });
}

function parseNumberFlag(args: string[], flag: string, fallback: number): number {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return fallback;
  const parsed = Number(args[idx + 1]);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(`Invalid integer for ${flag}: ${args[idx + 1]}`);
  }
  return parsed;
}

function parseStringFlag(args: string[], flag: string): string | null {
  const idx = args.indexOf(flag);
  if (idx === -1 || idx + 1 >= args.length) return null;
  return args[idx + 1];
}

function loadDataset(path: string): BenchmarkQuery[] {
  return JSON.parse(readFileSync(path, "utf8")) as BenchmarkQuery[];
}

function loadCache(): EmbeddingCache {
  if (!existsSync(CACHE_PATH)) {
    throw new Error(
      `Missing ${CACHE_PATH}. Run "npm run eval:cache-embeddings" locally first.`
    );
  }
  return JSON.parse(readFileSync(CACHE_PATH, "utf8")) as EmbeddingCache;
}

async function evaluateDataset(
  name: string,
  queries: BenchmarkQuery[],
  cache: EmbeddingCache | null,
  searchByContent: (
    query: string,
    options?: { embedding?: number[]; throwOnError?: boolean; timeoutMs?: number }
  ) => Promise<Array<{ title: string; page?: number }>>
): Promise<DatasetScore> {
  const buckets: Record<string, { hits: number; errors: number; total: number }> =
    {};
  const results: QueryResult[] = [];
  let hits = 0;
  let errors = 0;
  let pageChecked = 0;
  let pageHits = 0;

  for (const item of queries) {
    const embedding = cache?.embeddings[item.query];
    if (cache && !Array.isArray(embedding)) {
      throw new Error(
        `Missing cached embedding for "${item.query}". Run "npm run eval:cache-embeddings".`
      );
    }

    if (!buckets[item.bucket]) {
      buckets[item.bucket] = { hits: 0, errors: 0, total: 0 };
    }
    buckets[item.bucket].total++;

    let chunks: Array<{ title: string; page?: number }>;
    try {
      chunks = await withRetry(item.query, () =>
        searchByContent(item.query, {
          ...(embedding ? { embedding } : {}),
          throwOnError: true,
          timeoutMs: RPC_TIMEOUT_MS,
        })
      );
    } catch (err) {
      errors++;
      buckets[item.bucket].errors++;
      results.push({
        bucket: item.bucket,
        origin: item.origin,
        query: item.query,
        truth: item.truth,
        status: "error",
        error: err instanceof Error ? err.message : String(err),
        topDocs: [],
        expectedPages: item.expectedPages,
      });
      continue;
    }

    const distinctDocs: string[] = [];
    for (const chunk of chunks) {
      const title = chunk.title ?? "?";
      if (!distinctDocs.includes(title)) {
        distinctDocs.push(title);
      }
    }

    const hit = isTopKHit(distinctDocs, item.truth, 3);
    if (hit) {
      hits++;
      buckets[item.bucket].hits++;
    }

    let pageHit: boolean | undefined;
    let top3RetrievedPages: number[] | undefined;
    if (item.expectedPages) {
      pageChecked++;
      const docNeedle = normalize(item.expectedPages.doc);
      // Match the top-3 discipline of the document gate: check only the top 3 chunks.
      const matchingPages = chunks
        .slice(0, 3)
        .filter(
          (c) =>
            normalize(c.title ?? "").includes(docNeedle) &&
            typeof c.page === "number"
        )
        .map((c) => c.page as number);
      top3RetrievedPages = [...new Set(matchingPages)];
      pageHit = top3RetrievedPages.some((p) =>
        item.expectedPages!.pdf.includes(p)
      );
      if (pageHit) pageHits++;
    }

    results.push({
      bucket: item.bucket,
      origin: item.origin,
      query: item.query,
      truth: item.truth,
      status: hit ? "hit" : "miss",
      topDocs: distinctDocs.slice(0, 5),
      pageHit,
      top3RetrievedPages,
      expectedPages: item.expectedPages,
    });
  }

  return {
    name,
    total: queries.length,
    hits,
    errors,
    pageChecked,
    pageHits,
    buckets,
    results,
  };
}

function printScore(score: DatasetScore, minHits: number): void {
  console.log(`\n=== ${score.name} (top-3 hit rate) ===`);
  for (const [bucket, stats] of Object.entries(score.buckets)) {
    const errSuffix = stats.errors > 0 ? ` (${stats.errors} ERROR)` : "";
    console.log(`  ${bucket.padEnd(20)} ${stats.hits}/${stats.total}${errSuffix}`);
  }
  const totalErrSuffix = score.errors > 0 ? ` (${score.errors} ERROR)` : "";
  console.log(
    `  ${"TOTAL".padEnd(20)} ${score.hits}/${score.total}${totalErrSuffix} (gate >= ${minHits}/${score.total})`
  );
  if (score.pageChecked > 0) {
    console.log(
      `  ${"TEXTBOOK PAGES (top3)".padEnd(20)} ${score.pageHits}/${score.pageChecked} (informational; not gated)`
    );
  }

  const infraErrors = score.results.filter((r) => r.status === "error");
  if (infraErrors.length > 0) {
    console.log("\n  Infrastructure / RPC errors:");
    for (const item of infraErrors) {
      console.log(`  - [ERROR] [${item.bucket}] "${item.query}"`);
      console.log(`      ${item.error}`);
    }
  }

  const misses = score.results.filter((r) => r.status === "miss");
  if (misses.length > 0) {
    console.log("\n  Document misses:");
    for (const miss of misses) {
      console.log(`  - [${miss.bucket}] "${miss.query}"`);
      console.log(`      expected: ${miss.truth.join(" | ")}`);
      console.log(
        `      got top3: ${miss.topDocs.slice(0, 3).join(" | ") || "(none)"}`
      );
    }
  }

  const pageMisses = score.results.filter(
    (r) => r.status !== "error" && r.expectedPages && !r.pageHit
  );
  if (pageMisses.length > 0) {
    console.log("\n  Textbook top-3 page misses (informational):");
    for (const miss of pageMisses) {
      console.log(`  - [${miss.bucket}] "${miss.query}"`);
      console.log(
        `      expected: ${miss.expectedPages!.printed.join(" | ")} (PDF ${miss.expectedPages!.pdf.join(", ")})`
      );
      console.log(
        `      got top-3 PDF pages: ${miss.top3RetrievedPages?.join(", ") || "(none)"}`
      );
    }
  }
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

  const tuningScore = await evaluateDataset(
    "Tuning set (benchmark.json)",
    tuningQueries,
    cache,
    searchByContent
  );
  const heldoutScore = await evaluateDataset(
    "Held-out set (heldout.json)",
    heldoutQueries,
    cache,
    searchByContent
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
