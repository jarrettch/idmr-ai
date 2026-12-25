import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRetrieval } from "../lib/retrieval-core";
import { createReadOnlySupabaseClient, McpConfigError } from "./db";
import { loadMcpEnv } from "./env";
import { createMcpServer } from "./server";

async function main(): Promise<void> {
  loadMcpEnv();

  if (!process.env.OPENAI_API_KEY?.trim()) {
    console.error(
      "[idmr-ai mcp] Startup failed: missing OPENAI_API_KEY (required to embed search queries)."
    );
    process.exit(1);
  }

  let supabase;
  try {
    supabase = createReadOnlySupabaseClient(process.env);
  } catch (err) {
    const message =
      err instanceof McpConfigError
        ? err.message
        : err instanceof Error
          ? err.message
          : String(err);
    console.error(`[idmr-ai mcp] Startup failed: ${message}`);
    process.exit(1);
  }

  const retrieval = createRetrieval(supabase);

  const readCheck = await retrieval.verifyReadAccess();
  if (!readCheck.ok) {
    console.error(`[idmr-ai mcp] Startup failed: ${readCheck.reason}`);
    process.exit(1);
  }

  const server = createMcpServer({ retrieval });
  const transport = new StdioServerTransport();

  const shutdown = async () => {
    try {
      await server.close();
    } finally {
      process.exit(0);
    }
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await server.connect(transport);
  console.error("[idmr-ai mcp] Server connected on stdio (role=mcp_readonly).");
}

main().catch((err) => {
  const detail = err instanceof Error ? err.message : String(err);
  console.error(`[idmr-ai mcp] Fatal startup error: ${detail}`);
  process.exit(1);
});
