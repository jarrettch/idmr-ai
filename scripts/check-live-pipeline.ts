import { createClient } from "@supabase/supabase-js";
import { config } from "dotenv";
import { resolveDocumentTitle } from "../src/lib/resolve-document";

config({ path: ".env.local" });

const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
const secret = process.env.SUPABASE_SECRET_KEY;
if (!url || !secret) {
  throw new Error(
    "Live checks require NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SECRET_KEY"
  );
}

const supabase = createClient(url, secret);
let failed = 0;

function check(name: string, passed: boolean, detail: string): void {
  if (passed) {
    console.log(`✓ ${name}`);
    return;
  }
  failed++;
  console.error(`✗ ${name}\n  ${detail}`);
}

function distinctTitles(rows: Array<Record<string, unknown>> | null): string[] {
  return [
    ...new Set((rows ?? []).map((row) => String(row.title))),
  ].sort();
}

async function main(): Promise<void> {
  const exactTitle = "Satanic Spirits";

  const { data: sequential, error: sequentialError } = await supabase.rpc(
    "chunks_by_title",
    {
      filter_title: exactTitle,
      max_chunks: 1000,
    }
  );
  const sequentialTitles = distinctTitles(sequential);
  check(
    "chunks_by_title prefers an exact title",
    !sequentialError &&
      sequentialTitles.length === 1 &&
      sequentialTitles[0] === exactTitle,
    `error=${sequentialError?.message ?? "none"} titles=${JSON.stringify(sequentialTitles)}`
  );

  const { getEmbedding } = await import("../src/lib/embeddings");
  const embedding = await getEmbedding(
    "What does this transcript teach about satanic spirits?"
  );
  const { data: filtered, error: filteredError } = await supabase.rpc(
    "match_chunks_filtered",
    {
      query_embedding: embedding,
      filter_title: exactTitle,
      match_count: 1000,
      match_threshold: -2,
    }
  );
  const filteredTitles = distinctTitles(filtered);
  check(
    "match_chunks_filtered prefers an exact title",
    !filteredError &&
      filteredTitles.length === 1 &&
      filteredTitles[0] === exactTitle,
    `error=${filteredError?.message ?? "none"} titles=${JSON.stringify(filteredTitles)}`
  );

  const originalQuery = "Summarize the Sunday Morning in 74/75 transcript";
  const canonical = resolveDocumentTitle(originalQuery);
  const { data: sundayChunks, error: sundayError } = canonical
    ? await supabase.rpc("chunks_by_title", {
        filter_title: canonical,
        max_chunks: 40,
      })
    : { data: null, error: null };
  const sundayTitles = distinctTitles(sundayChunks);
  check(
    "original Sunday Morning query reaches the expected live document",
    canonical === "Truth Through Dr. Kinley's Vision" &&
      !sundayError &&
      (sundayChunks?.length ?? 0) > 0 &&
      sundayTitles.length === 1 &&
      sundayTitles[0] === canonical,
    `canonical=${JSON.stringify(canonical)} error=${sundayError?.message ?? "none"} titles=${JSON.stringify(sundayTitles)}`
  );

  const { data: excluded, error: excludedError } = await supabase
    .from("documents")
    .select("id")
    .eq("source", "transcript")
    .eq("title", "Transcripts")
    .limit(1);
  check(
    'junk "Transcripts" document is absent',
    !excludedError && (excluded?.length ?? 0) === 0,
    `error=${excludedError?.message ?? "none"} rows=${excluded?.length ?? 0}`
  );

  // --- hybrid retrieval (match_chunks_hybrid) ---
  const perDocument = 3;
  const titleQuery = "Book of Jasher";
  const titleEmbedding = await getEmbedding(titleQuery);
  const { data: hybrid, error: hybridError } = await supabase.rpc(
    "match_chunks_hybrid",
    {
      query_embedding: titleEmbedding,
      query_text: titleQuery,
      match_count: 15,
      per_document: perDocument,
    }
  );
  check(
    "match_chunks_hybrid exists and returns results",
    !hybridError && (hybrid?.length ?? 0) > 0,
    `error=${hybridError?.message ?? "none"} rows=${hybrid?.length ?? 0} (apply supabase/schema.sql if the function is missing)`
  );

  const hybridRows = (hybrid ?? []) as Array<Record<string, unknown>>;
  const perDocCounts = new Map<string, number>();
  for (const row of hybridRows) {
    const key = String(row.title);
    perDocCounts.set(key, (perDocCounts.get(key) ?? 0) + 1);
  }
  const worst = [...perDocCounts.entries()].sort((a, b) => b[1] - a[1])[0];
  check(
    "match_chunks_hybrid honours the per-document cap",
    !hybridError && (worst?.[1] ?? 0) <= perDocument,
    `worst=${JSON.stringify(worst)} cap=${perDocument}`
  );

  // The title branch is what the benchmark's bucket-A/B misses needed: an
  // exact-title query must surface its own document, not just topical neighbours.
  const hybridTop3 = [
    ...new Set(hybridRows.map((row) => String(row.title))),
  ].slice(0, 3);
  check(
    "match_chunks_hybrid surfaces the titled document in the top 3",
    !hybridError && hybridTop3.includes(titleQuery),
    `top3=${JSON.stringify(hybridTop3)} expected to contain ${JSON.stringify(titleQuery)}`
  );

  // Scores are reciprocal-rank-fusion sums, so they must descend monotonically.
  const scores: number[] = hybridRows.map((row) => row.similarity as number);
  check(
    "match_chunks_hybrid returns descending fused scores",
    !hybridError &&
      scores.length > 0 &&
      scores.every((score, i) => i === 0 || score <= scores[i - 1]),
    `scores=${JSON.stringify(scores.slice(0, 5))}`
  );

  const forbiddenPhrases = [
    "indicates that the speaker ended",
    "group comments and general conversation has not been transcribed",
    "audience responses are only included",
    "means that the word or sentence was not completed",
  ];
  for (const phrase of forbiddenPhrases) {
    const { data, error } = await supabase
      .from("chunks")
      .select("id")
      .ilike("content", `%${phrase}%`)
      .limit(1);
    check(
      `live chunks exclude ${JSON.stringify(phrase)}`,
      !error && (data?.length ?? 0) === 0,
      `error=${error?.message ?? "none"} rows=${data?.length ?? 0}`
    );
  }

  // --------------------------------------------------------------------------
  // Rate limiting
  //
  // Driven through synthetic keys with explicit limits, so the live caps are
  // untouched and the probe rows can be deleted afterwards. The one shared
  // thing these checks do touch is the site-wide daily counter, which they
  // advance by a single request — out of a 2000/day cap.
  // --------------------------------------------------------------------------

  type LimitRow = {
    allowed: boolean;
    scope: string | null;
    retry_after: number;
    ip_minute: number;
    ip_day: number;
    global_day: number;
  };

  async function callLimiter(
    key: string,
    overrides: Partial<{
      p_ip_minute_limit: number;
      p_ip_day_limit: number;
      p_global_day_limit: number;
    }> = {}
  ): Promise<{ row: LimitRow | undefined; error: string }> {
    const { data, error } = await supabase.rpc("check_rate_limit", {
      p_key: key,
      p_ip_minute_limit: 1000,
      p_ip_day_limit: 1000,
      p_global_day_limit: 0,
      ...overrides,
    });
    return {
      row: (data as LimitRow[] | null)?.[0],
      error: error?.message ?? "none",
    };
  }

  // Latest window rather than a computed UTC midnight, so this does not
  // depend on the database's timezone.
  async function globalDayCount(): Promise<number> {
    const { data } = await supabase
      .from("rate_limit_counters")
      .select("requests")
      .eq("bucket", "global:day")
      .order("window_start", { ascending: false })
      .limit(1);
    return (data as Array<{ requests: number }> | null)?.[0]?.requests ?? 0;
  }

  const probe = `check-${Math.random().toString(16).slice(2, 10)}`;

  const firstCall = await callLimiter(probe, { p_ip_minute_limit: 2 });
  check(
    "check_rate_limit exists and allows a first request",
    firstCall.error === "none" && firstCall.row?.allowed === true,
    `error=${firstCall.error} row=${JSON.stringify(firstCall.row)} (apply supabase/schema.sql if the function is missing)`
  );

  await callLimiter(probe, { p_ip_minute_limit: 2 });
  const burst = await callLimiter(probe, { p_ip_minute_limit: 2 });
  const burstRetry = burst.row?.retry_after ?? -1;
  check(
    "check_rate_limit refuses a burst past the per-minute cap",
    burst.row?.allowed === false &&
      burst.row?.scope === "ip_minute" &&
      burstRetry > 0 &&
      burstRetry <= 60,
    `row=${JSON.stringify(burst.row)} (expected scope=ip_minute with retry_after inside the minute)`
  );

  // The probe has four requests on its day counter by now, so a cap of three
  // must refuse — and must report the day scope, not the minute one.
  const daily = await callLimiter(probe, { p_ip_day_limit: 3 });
  const dailyRetry = daily.row?.retry_after ?? -1;
  check(
    "check_rate_limit refuses past the per-day cap with the day's reset",
    daily.row?.allowed === false &&
      daily.row?.scope === "ip_day" &&
      dailyRetry > 0 &&
      dailyRetry <= 86400,
    `row=${JSON.stringify(daily.row)} ip_day=${daily.row?.ip_day ?? "?"}`
  );

  // The property that keeps the site-wide cap from becoming an amplifier:
  // a request already refused by its own cap must not advance the global
  // counter. (Assumes no concurrent live traffic between the two reads.)
  const amplify = `check-${Math.random().toString(16).slice(2, 10)}`;
  await callLimiter(amplify, {
    p_ip_minute_limit: 1,
    p_global_day_limit: 2000,
  });
  const beforeRefused = await globalDayCount();
  const refused = await callLimiter(amplify, {
    p_ip_minute_limit: 1,
    p_global_day_limit: 2000,
  });
  const afterRefused = await globalDayCount();
  check(
    "a request refused by its own cap does not advance the global counter",
    refused.row?.allowed === false &&
      refused.row?.scope === "ip_minute" &&
      afterRefused === beforeRefused,
    `before=${beforeRefused} after=${afterRefused} row=${JSON.stringify(refused.row)}`
  );

  // Trip the global branch against whatever the counter already stands at,
  // so the assertion holds on a quiet day and a busy one alike.
  const currentGlobal = await globalDayCount();
  const globalTrip = await callLimiter(
    `check-${Math.random().toString(16).slice(2, 10)}`,
    { p_global_day_limit: currentGlobal }
  );
  check(
    "check_rate_limit refuses everyone once the site-wide cap is reached",
    currentGlobal > 0 &&
      globalTrip.row?.allowed === false &&
      globalTrip.row?.scope === "global_day" &&
      (globalTrip.row?.global_day ?? 0) > currentGlobal,
    `cap=${currentGlobal} row=${JSON.stringify(globalTrip.row)}`
  );

  const { error: cleanupError } = await supabase
    .from("rate_limit_counters")
    .delete()
    .like("bucket", "ip:%:check-%");
  check(
    "rate limit probe rows are removed",
    !cleanupError,
    `error=${cleanupError?.message ?? "none"} (leftover ip:*:check-* rows are harmless but should not accumulate)`
  );

  if (failed > 0) {
    console.error(`\n${failed} live pipeline check(s) FAILED`);
    process.exit(1);
  }
  console.log("\n✓ all live pipeline checks pass");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
