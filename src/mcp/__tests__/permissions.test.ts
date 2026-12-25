import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { createClient } from "@supabase/supabase-js";
import { parse } from "dotenv";
import { createReadOnlySupabaseClient } from "../db";

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, "../../..");
const envLocalPath = path.join(repoRoot, ".env.local");

function getLiveConfig() {
  const fileEnv = existsSync(envLocalPath)
    ? parse(readFileSync(envLocalPath, "utf8"))
    : {};
  const read = (k: string) => process.env[k] || fileEnv[k];
  return {
    url: read("NEXT_PUBLIC_SUPABASE_URL"),
    publishableKey: read("SUPABASE_PUBLISHABLE_KEY"),
    mcpJwt: read("MCP_SUPABASE_JWT"),
    secretKey: read("SUPABASE_SECRET_KEY"),
  };
}

describe("Database least-privilege and negative permission checks", () => {
  const cfg = getLiveConfig();
  const hasMcpCreds = Boolean(cfg.url && cfg.publishableKey && cfg.mcpJwt);

  it("mcp_readonly can read documents, chunks, and retrieval RPCs", async (t) => {
    if (!hasMcpCreds) {
      t.skip("live Supabase credentials not configured");
      return;
    }

    const mcp = createReadOnlySupabaseClient({
      NEXT_PUBLIC_SUPABASE_URL: cfg.url,
      SUPABASE_PUBLISHABLE_KEY: cfg.publishableKey,
      MCP_SUPABASE_JWT: cfg.mcpJwt,
    });

    const docs = await mcp.from("documents").select("id, title").limit(1);
    assert.equal(docs.error, null);
    assert.equal(docs.data?.length, 1);

    const chunks = await mcp.from("chunks").select("id").limit(1);
    assert.equal(chunks.error, null);
    assert.equal(chunks.data?.length, 1);

    const rpc = await mcp.rpc("chunks_by_title", {
      filter_title: "Here I Am",
      max_chunks: 1,
    });
    assert.equal(rpc.error, null);
    assert.ok((rpc.data?.length ?? 0) > 0);
  });

  it("mcp_readonly cannot write to documents or chunks", async (t) => {
    if (!hasMcpCreds) {
      t.skip("live Supabase credentials not configured");
      return;
    }

    const mcp = createReadOnlySupabaseClient({
      NEXT_PUBLIC_SUPABASE_URL: cfg.url,
      SUPABASE_PUBLISHABLE_KEY: cfg.publishableKey,
      MCP_SUPABASE_JWT: cfg.mcpJwt,
    });

    const insertDoc = await mcp.from("documents").insert({
      source: "transcript",
      title: "__mcp_perm_test_must_fail__",
    });
    assert.equal(insertDoc.error?.code, "42501");

    const updateDoc = await mcp
      .from("documents")
      .update({ speaker: "mutated" })
      .eq("title", "__mcp_perm_test_nonexistent__");
    assert.equal(updateDoc.error?.code, "42501");

    const deleteDoc = await mcp
      .from("documents")
      .delete()
      .eq("title", "__nonexistent__");
    assert.equal(deleteDoc.error?.code, "42501");

    const insertChunk = await mcp.from("chunks").insert({
      document_id: 1,
      content: "must fail",
      chunk_index: 999999,
    });
    assert.equal(insertChunk.error?.code, "42501");
  });

  it("mcp_readonly cannot read rate_limit_counters or execute check_rate_limit", async (t) => {
    if (!hasMcpCreds) {
      t.skip("live Supabase credentials not configured");
      return;
    }

    const mcp = createReadOnlySupabaseClient({
      NEXT_PUBLIC_SUPABASE_URL: cfg.url,
      SUPABASE_PUBLISHABLE_KEY: cfg.publishableKey,
      MCP_SUPABASE_JWT: cfg.mcpJwt,
    });

    const counters = await mcp.from("rate_limit_counters").select("bucket").limit(1);
    assert.equal(counters.error?.code, "42501");

    const rpc = await mcp.rpc("check_rate_limit", {
      p_key: "mcp-negative-test",
      p_ip_minute_limit: 0,
      p_ip_day_limit: 0,
      p_global_day_limit: 0,
    });
    assert.equal(rpc.error?.code, "42501");
  });

  it("anon still reads zero rows and cannot execute check_rate_limit", async (t) => {
    if (!cfg.url || !cfg.publishableKey) {
      t.skip("live Supabase credentials not configured");
      return;
    }

    const anon = createClient(cfg.url, cfg.publishableKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    const docs = await anon.from("documents").select("id").limit(1);
    assert.equal(docs.error, null);
    assert.equal(docs.data?.length, 0);

    const chunks = await anon.from("chunks").select("id").limit(1);
    assert.equal(chunks.error, null);
    assert.equal(chunks.data?.length, 0);

    const rpc = await anon.rpc("chunks_by_title", {
      filter_title: "Here I Am",
      max_chunks: 1,
    });
    assert.equal(rpc.error, null);
    assert.equal(rpc.data?.length, 0);

    const limiter = await anon.rpc("check_rate_limit", {
      p_key: "anon-negative-test",
      p_ip_minute_limit: 0,
      p_ip_day_limit: 0,
      p_global_day_limit: 0,
    });
    assert.equal(limiter.error?.code, "42501");
  });

  it("service_role can still execute check_rate_limit after revoking from PUBLIC", async (t) => {
    if (!cfg.url || !cfg.secretKey) {
      t.skip("SUPABASE_SECRET_KEY not configured");
      return;
    }

    const service = createClient(cfg.url, cfg.secretKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });

    // Zero limits verify execute permission without inserting counter rows.
    const res = await service.rpc("check_rate_limit", {
      p_key: "service-role-verify",
      p_ip_minute_limit: 0,
      p_ip_day_limit: 0,
      p_global_day_limit: 0,
    });
    assert.equal(res.error, null);
    const row = Array.isArray(res.data) ? res.data[0] : res.data;
    assert.equal(row?.allowed, true);
  });
});
