import { writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, "..");
const tsxBin = path.join(repoRoot, "node_modules/.bin/tsx");
const stdioEntry = path.join(repoRoot, "src/mcp/stdio.ts");

function buildChildEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined || key === "SUPABASE_SECRET_KEY") continue;
    env[key] = val;
  }
  return env;
}

interface SizeStats {
  queries: number;
  contentBytesTotal: number;
  structuredBytesTotal: number;
  contentBytesMax: number;
  structuredBytesMax: number;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const noGate = args.includes("--no-gate");
  const tuningMin = parseNumberFlag(args, "--tuning-min", DEFAULT_TUNING_MIN);
  const heldoutMin = parseNumberFlag(args, "--heldout-min", DEFAULT_HELDOUT_MIN);
  const jsonOut = parseStringFlag(args, "--json");

  const tuningQueries = loadDataset(TUNING_PATH);
  const heldoutQueries = loadDataset(HELDOUT_PATH);

  const transport = new StdioClientTransport({
    command: tsxBin,
    args: [stdioEntry],
    env: buildChildEnv(),
    stderr: "pipe",
  });

  const stderrChunks: string[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => {
    stderrChunks.push(chunk.toString("utf8"));
  });

  const client = new Client({ name: "idmr-mcp-eval", version: "1.0.0" });

  const sizeStats: SizeStats = {
    queries: 0,
    contentBytesTotal: 0,
    structuredBytesTotal: 0,
    contentBytesMax: 0,
    structuredBytesMax: 0,
  };

  try {
    await client.connect(transport);
  } catch (err) {
    const detail = stderrChunks.join("").trim();
    throw new Error(
      `Failed to connect to MCP server: ${err instanceof Error ? err.message : String(err)}` +
        (detail ? `\nServer stderr:\n${detail}` : "")
    );
  }

  try {
    const callSearch = async (item: { query: string }) => {
      const res = await client.callTool({
        name: "search_lectures",
        arguments: { query: item.query },
      });

      if (res.isError) {
        const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "unknown error";
        throw new Error(`MCP tool error: ${text}`);
      }

      const contentBytes = Buffer.byteLength(
        JSON.stringify(res.content ?? []),
        "utf8"
      );
      const structuredBytes = Buffer.byteLength(
        JSON.stringify(res.structuredContent ?? {}),
        "utf8"
      );
      sizeStats.queries++;
      sizeStats.contentBytesTotal += contentBytes;
      sizeStats.structuredBytesTotal += structuredBytes;
      sizeStats.contentBytesMax = Math.max(sizeStats.contentBytesMax, contentBytes);
      sizeStats.structuredBytesMax = Math.max(
        sizeStats.structuredBytesMax,
        structuredBytes
      );

      const structured = res.structuredContent as {
        results?: Array<{ title: string; page?: number | null }>;
      };
      if (!Array.isArray(structured?.results)) {
        throw new Error("MCP search_lectures returned missing structuredContent.results");
      }
      return structured.results;
    };

    const tuningScore = await scoreDataset(
      "MCP Tuning set (benchmark.json)",
      tuningQueries,
      callSearch
    );
    const heldoutScore = await scoreDataset(
      "MCP Held-out set (heldout.json)",
      heldoutQueries,
      callSearch
    );

    printScore(tuningScore, tuningMin);
    printScore(heldoutScore, heldoutMin);

    if (sizeStats.queries > 0) {
      const avgContent = Math.round(sizeStats.contentBytesTotal / sizeStats.queries);
      const avgStructured = Math.round(
        sizeStats.structuredBytesTotal / sizeStats.queries
      );
      const avgTotal = avgContent + avgStructured;
      const duplicatedEstimate = avgStructured * 2;
      const savedPct = Math.round(
        ((duplicatedEstimate - avgTotal) / duplicatedEstimate) * 100
      );
      console.log("\n=== MCP search_lectures response sizes (UTF-8 bytes) ===");
      console.log(
        `  content summary     avg ${avgContent} B   max ${sizeStats.contentBytesMax} B`
      );
      console.log(
        `  structuredContent   avg ${avgStructured} B   max ${sizeStats.structuredBytesMax} B`
      );
      console.log(
        `  combined            avg ${avgTotal} B (~${savedPct}% smaller than duplicating full JSON in content)`
      );
    }

    if (jsonOut) {
      writeFileSync(
        jsonOut,
        `${JSON.stringify(
          { tuning: tuningScore, heldout: heldoutScore, responseSizes: sizeStats },
          null,
          2
        )}\n`
      );
      console.log(`\nWrote detailed results to ${jsonOut}`);
    }

    if (noGate) return;

    const totalErrors = tuningScore.errors + heldoutScore.errors;
    if (totalErrors > 0) {
      console.error(
        `\nMCP retrieval gate FAILED (infrastructure error): ${totalErrors} query error(s) after ${MAX_RETRIES} attempts.`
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
      console.error("\nMCP retrieval gate FAILED:");
      for (const msg of failures) console.error(`  - ${msg}`);
      process.exit(1);
    }

    console.log("\nMCP retrieval gate PASSED.");
  } finally {
    await client.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
