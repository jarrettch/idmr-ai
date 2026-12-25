import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { config } from "dotenv";
import { shouldIncludeDocument } from "./document-policy";
import { extractTranscriptMetadata } from "./extract-metadata";
import { METADATA_OVERRIDES } from "./metadata-overrides";

export const EXPECTED_TRANSCRIPT_COUNT = 98;

export interface DbTranscriptRow {
  id: number;
  source: "transcript";
  title: string;
  speaker: string | null;
  date: string | null;
}

export interface TargetTranscriptMetadata {
  title: string;
  speaker: string | null;
  date: string | null;
}

export interface MetadataChange {
  id: number;
  title: string;
  prevSpeaker: string | null;
  nextSpeaker: string | null;
  prevDate: string | null;
  nextDate: string | null;
}

export interface MetadataUpdatePlan {
  matchedCount: number;
  changes: MetadataChange[];
  unchangedCount: number;
}

export interface MetadataBackup {
  createdAt: string;
  expectedCount: number;
  rows: DbTranscriptRow[];
}

function assertUniqueTitles(label: string, titles: string[]): Set<string> {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const title of titles) {
    if (seen.has(title)) duplicates.push(title);
    seen.add(title);
  }
  if (duplicates.length > 0) {
    throw new Error(
      `Duplicate titles in ${label}: ${duplicates.join(", ")}`
    );
  }
  return seen;
}

/**
 * Compute metadata-only (speaker, date) updates by exact canonical title.
 * Aborts unless all expected transcripts match 1-to-1 with the database and
 * every key in `METADATA_OVERRIDES` maps to a real transcript.
 */
export function planMetadataUpdates(
  targets: TargetTranscriptMetadata[],
  dbRows: DbTranscriptRow[],
  options?: { expectedCount?: number; validateOverrides?: boolean }
): MetadataUpdatePlan {
  const expectedCount = options?.expectedCount ?? EXPECTED_TRANSCRIPT_COUNT;
  const validateOverrides = options?.validateOverrides ?? true;

  const targetTitles = assertUniqueTitles(
    "raw transcripts",
    targets.map((t) => t.title)
  );
  const dbTitles = assertUniqueTitles(
    "database transcripts",
    dbRows.map((r) => r.title)
  );

  if (targets.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} raw transcripts, found ${targets.length}. Aborting.`
    );
  }
  if (dbRows.length !== expectedCount) {
    throw new Error(
      `Expected ${expectedCount} transcript rows in documents, found ${dbRows.length}. Aborting.`
    );
  }

  const missingInDb = [...targetTitles].filter((t) => !dbTitles.has(t));
  const missingInRaw = [...dbTitles].filter((t) => !targetTitles.has(t));
  if (missingInDb.length > 0 || missingInRaw.length > 0) {
    const parts: string[] = [];
    if (missingInDb.length > 0) {
      parts.push(`missing in DB (${missingInDb.length}): ${missingInDb.join("; ")}`);
    }
    if (missingInRaw.length > 0) {
      parts.push(`missing in data/raw (${missingInRaw.length}): ${missingInRaw.join("; ")}`);
    }
    throw new Error(
      `Transcript title mismatch — refusing partial update: ${parts.join(" | ")}`
    );
  }

  if (validateOverrides) {
    const unknownOverrides = [...METADATA_OVERRIDES.keys()].filter(
      (title) => !targetTitles.has(title)
    );
    if (unknownOverrides.length > 0) {
      throw new Error(
        `Unknown title(s) in scripts/metadata-overrides.ts: ${unknownOverrides.join("; ")}`
      );
    }
  }

  const dbByTitle = new Map(dbRows.map((row) => [row.title, row]));
  const changes: MetadataChange[] = [];
  let unchangedCount = 0;

  for (const target of [...targets].sort((a, b) =>
    a.title.localeCompare(b.title)
  )) {
    const current = dbByTitle.get(target.title)!;
    if (
      current.speaker !== target.speaker ||
      current.date !== target.date
    ) {
      changes.push({
        id: current.id,
        title: current.title,
        prevSpeaker: current.speaker,
        nextSpeaker: target.speaker,
        prevDate: current.date,
        nextDate: target.date,
      });
    } else {
      unchangedCount++;
    }
  }

  return {
    matchedCount: dbRows.length,
    changes,
    unchangedCount,
  };
}

/**
 * Compute rollback updates from a saved JSON backup, verifying every backed-up
 * (id, title) still matches the database 1-to-1.
 */
export function planMetadataRollback(
  backup: MetadataBackup,
  dbRows: DbTranscriptRow[]
): MetadataUpdatePlan {
  if (!Array.isArray(backup.rows) || backup.rows.length === 0) {
    throw new Error("Backup file has no rows.");
  }

  const plan = planMetadataUpdates(
    backup.rows.map((r) => ({
      title: r.title,
      speaker: r.speaker,
      date: r.date,
    })),
    dbRows,
    { expectedCount: backup.expectedCount, validateOverrides: false }
  );

  const dbByTitle = new Map(dbRows.map((row) => [row.title, row]));
  for (const row of backup.rows) {
    const current = dbByTitle.get(row.title);
    if (!current || current.id !== row.id) {
      throw new Error(
        `ID mismatch for "${row.title}": backup id=${row.id}, DB id=${current?.id ?? "missing"}. Aborting rollback.`
      );
    }
  }

  return plan;
}

function sqlLiteral(value: string | null): string {
  if (value === null) return "NULL";
  return `'${value.replace(/'/g, "''")}'`;
}

/**
 * Render an idempotent SQL transaction to restore backed-up speaker and date
 * values directly in the Supabase SQL Editor if needed.
 */
export function renderRollbackSql(backup: MetadataBackup): string {
  const lines = [
    `-- Rollback documents(speaker, date) to snapshot captured at ${backup.createdAt}`,
    `-- Rows: ${backup.rows.length} (source = 'transcript' only; titles and chunks untouched)`,
    "BEGIN;",
  ];
  for (const row of [...backup.rows].sort((a, b) =>
    a.title.localeCompare(b.title)
  )) {
    lines.push(
      `UPDATE public.documents SET speaker = ${sqlLiteral(row.speaker)}, date = ${sqlLiteral(row.date)} ` +
        `WHERE id = ${row.id} AND source = 'transcript' AND title = ${sqlLiteral(row.title)};`
    );
  }
  lines.push("COMMIT;");
  return `${lines.join("\n")}\n`;
}

export function loadRawTargets(rawDir: string): TargetTranscriptMetadata[] {
  const files = readdirSync(rawDir)
    .filter((f) => f.endsWith(".json"))
    .sort();
  const targets: TargetTranscriptMetadata[] = [];

  for (const file of files) {
    const raw = JSON.parse(readFileSync(path.join(rawDir, file), "utf8")) as {
      title: string;
      content: string;
    };
    if (!shouldIncludeDocument({ source: "transcript", title: raw.title })) {
      continue;
    }
    const { speaker, date } = extractTranscriptMetadata(raw.title, raw.content);
    targets.push({ title: raw.title, speaker, date });
  }

  return targets;
}

export interface ParsedUpdateArgs {
  apply: boolean;
  rollbackPath: string | null;
}

export function parseUpdateArgs(args: string[]): ParsedUpdateArgs {
  const apply = args.includes("--apply");
  const idx = args.indexOf("--rollback");
  if (idx === -1) {
    return { apply, rollbackPath: null };
  }
  const value = args[idx + 1];
  if (!value || value.trim() === "" || value.startsWith("-")) {
    throw new Error(
      "--rollback requires a backup file path (got missing value or another flag)."
    );
  }
  return { apply, rollbackPath: value };
}

function formatVal(v: string | null): string {
  return v === null ? "null" : JSON.stringify(v);
}

function printDiff(plan: MetadataUpdatePlan, modeLabel: string): void {
  const speakerDiffs = plan.changes.filter(
    (c) => c.prevSpeaker !== c.nextSpeaker
  ).length;
  const dateDiffs = plan.changes.filter((c) => c.prevDate !== c.nextDate).length;

  console.log(
    `\n[${modeLabel}] Matched ${plan.matchedCount}/${EXPECTED_TRANSCRIPT_COUNT} transcripts ` +
      `(${plan.changes.length} to update: ${speakerDiffs} speaker, ${dateDiffs} date; ${plan.unchangedCount} unchanged)\n`
  );

  for (const [idx, c] of plan.changes.entries()) {
    console.log(`${String(idx + 1).padStart(2)}. [${c.id}] ${c.title}`);
    if (c.prevSpeaker !== c.nextSpeaker) {
      console.log(
        `    speaker: ${formatVal(c.prevSpeaker)} -> ${formatVal(c.nextSpeaker)}`
      );
    }
    if (c.prevDate !== c.nextDate) {
      console.log(
        `    date:    ${formatVal(c.prevDate)} -> ${formatVal(c.nextDate)}`
      );
    }
  }
}

async function fetchDbTranscripts(
  supabase: SupabaseClient
): Promise<DbTranscriptRow[]> {
  const { data, error } = await supabase
    .from("documents")
    .select("id, source, title, speaker, date")
    .eq("source", "transcript")
    .order("title", { ascending: true });

  if (error) {
    throw new Error(
      `Failed to fetch transcript rows (${error.code || "no-code"}): ${error.message}`
    );
  }

  return (data ?? []).map((row) => ({
    id: row.id as number,
    source: "transcript" as const,
    title: row.title as string,
    speaker: (row.speaker as string | null) ?? null,
    date: (row.date as string | null) ?? null,
  }));
}

async function applyChanges(
  supabase: SupabaseClient,
  changes: MetadataChange[]
): Promise<number> {
  let updated = 0;
  for (const c of changes) {
    const { data, error } = await supabase
      .from("documents")
      .update({ speaker: c.nextSpeaker, date: c.nextDate })
      .eq("id", c.id)
      .eq("source", "transcript")
      .eq("title", c.title)
      .select("id");

    if (error) {
      throw new Error(
        `Failed updating [${c.id}] "${c.title}" (${error.code || "no-code"}): ${error.message}`
      );
    }
    if (!data || data.length !== 1) {
      throw new Error(
        `Expected 1 row updated for [${c.id}] "${c.title}", got ${data?.length ?? 0}.`
      );
    }
    updated++;
  }
  return updated;
}

async function main(): Promise<void> {
  config({ path: ".env.local", quiet: true });

  const { apply, rollbackPath } = parseUpdateArgs(process.argv.slice(2));

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const secretKey = process.env.SUPABASE_SECRET_KEY;
  const publishableKey = process.env.SUPABASE_PUBLISHABLE_KEY;
  const mcpJwt = process.env.MCP_SUPABASE_JWT;

  if (!url) {
    throw new Error("Missing NEXT_PUBLIC_SUPABASE_URL in .env.local");
  }

  // Dry-run can read with mcp_readonly or secret key; --apply requires secret key.
  let supabase: SupabaseClient;
  if (apply) {
    if (!secretKey) {
      throw new Error("Missing SUPABASE_SECRET_KEY in .env.local (required for --apply).");
    }
    supabase = createClient(url, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  } else if (publishableKey && mcpJwt) {
    supabase = createClient(url, publishableKey, {
      accessToken: async () => mcpJwt,
    });
  } else if (secretKey) {
    supabase = createClient(url, secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
  } else {
    throw new Error(
      "Missing Supabase credentials in .env.local (need SUPABASE_PUBLISHABLE_KEY + MCP_SUPABASE_JWT, or SUPABASE_SECRET_KEY)."
    );
  }

  const dbRows = await fetchDbTranscripts(supabase);

  if (rollbackPath) {
    const backup = JSON.parse(
      readFileSync(rollbackPath, "utf8")
    ) as MetadataBackup;
    const plan = planMetadataRollback(backup, dbRows);
    printDiff(plan, apply ? "rollback --apply" : "rollback dry-run");

    if (!apply) {
      console.log(
        `\n[dry-run] No database writes performed. Re-run with --rollback ${rollbackPath} --apply to restore.`
      );
      return;
    }

    const restored = await applyChanges(supabase, plan.changes);
    const afterRows = await fetchDbTranscripts(supabase);
    const verify = planMetadataRollback(backup, afterRows);
    if (verify.changes.length !== 0) {
      throw new Error(
        `Post-rollback verification failed: ${verify.changes.length} row(s) still differ from backup.`
      );
    }
    console.log(`\nRollback complete: restored ${restored} row(s); verified 0 remaining diffs.`);
    return;
  }

  const rawDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../data/raw"
  );
  const targets = loadRawTargets(rawDir);
  const plan = planMetadataUpdates(targets, dbRows);
  printDiff(plan, apply ? "apply" : "dry-run");

  if (!apply) {
    console.log(
      "\n[dry-run] No database writes performed. Re-run with --apply to back up and update documents."
    );
    return;
  }

  const backupDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../data/backups"
  );
  mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const backup: MetadataBackup = {
    createdAt: new Date().toISOString(),
    expectedCount: EXPECTED_TRANSCRIPT_COUNT,
    rows: dbRows,
  };
  const jsonBackupPath = path.join(backupDir, `documents-metadata-${stamp}.json`);
  const sqlBackupPath = path.join(
    backupDir,
    `documents-metadata-${stamp}-rollback.sql`
  );
  writeFileSync(jsonBackupPath, `${JSON.stringify(backup, null, 2)}\n`);
  writeFileSync(sqlBackupPath, renderRollbackSql(backup));
  console.log(`\nBackup written:\n  JSON: ${jsonBackupPath}\n  SQL:  ${sqlBackupPath}`);

  const updated = await applyChanges(supabase, plan.changes);
  const afterRows = await fetchDbTranscripts(supabase);
  const verify = planMetadataUpdates(targets, afterRows);
  if (verify.changes.length !== 0) {
    throw new Error(
      `Post-update verification failed: ${verify.changes.length} row(s) still differ.`
    );
  }
  console.log(
    `\nUpdate complete: updated ${updated} row(s); verified 0 remaining diffs across all ${verify.matchedCount} transcripts.`
  );
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) ===
    path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(1);
  });
}
