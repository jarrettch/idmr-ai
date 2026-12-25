import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse } from "dotenv";

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(thisDir, "../../..");
const tsxBin = path.join(repoRoot, "node_modules/.bin/tsx");
const stdioEntry = path.join(repoRoot, "src/mcp/stdio.ts");
const stubEntry = path.join(repoRoot, "src/mcp/__tests__/stdio-stub-entry.ts");
const envLocalPath = path.join(repoRoot, ".env.local");

function loadDotenvFile(): Record<string, string> {
  if (!existsSync(envLocalPath)) return {};
  return parse(readFileSync(envLocalPath, "utf8"));
}

function hasLiveMcpCredentials(): boolean {
  const fileEnv = loadDotenvFile();
  const has = (k: string) => Boolean(process.env[k] || fileEnv[k]);
  return (
    has("NEXT_PUBLIC_SUPABASE_URL") &&
    has("SUPABASE_PUBLISHABLE_KEY") &&
    has("MCP_SUPABASE_JWT") &&
    has("OPENAI_API_KEY")
  );
}

function buildSanitizedParentEnv(): NodeJS.ProcessEnv & Record<string, string> {
  const clean: Record<string, string> = {
    NODE_ENV: process.env.NODE_ENV ?? "test",
  };
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    // Strip all Supabase/AI keys so the child process proves it starts without
    // SUPABASE_SECRET_KEY and loads allowlisted keys relative to the module.
    if (
      key === "SUPABASE_SECRET_KEY" ||
      key === "NEXT_PUBLIC_SUPABASE_URL" ||
      key === "SUPABASE_PUBLISHABLE_KEY" ||
      key === "MCP_SUPABASE_JWT" ||
      key === "OPENAI_API_KEY"
    ) {
      continue;
    }
    clean[key] = val;
  }
  return clean as NodeJS.ProcessEnv & Record<string, string>;
}

function assertContentMatchesStructured(
  res: Awaited<ReturnType<Client["callTool"]>>
): { summary: string; rawJson: string } {
  assert.notEqual(res.isError, true);
  const blocks = res.content as Array<{ type: string; text: string }>;
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, "text");
  assert.equal(blocks[1].type, "text");
  assert.doesNotMatch(blocks[0].text, /structuredContent/);
  assert.deepEqual(JSON.parse(blocks[1].text), res.structuredContent);
  return { summary: blocks[0].text, rawJson: blocks[1].text };
}

describe("MCP stdio transport integration (offline)", () => {
  it("spawns stdio server, lists tools, and calls all three tools over stdio", async () => {
    const transport = new StdioClientTransport({
      command: tsxBin,
      args: [stubEntry],
      cwd: os.tmpdir(),
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-stub-test", version: "1.0.0" });

    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        ["find_lecture", "search_lectures", "search_within_lecture"]
      );

      const searchRes = await client.callTool({
        name: "search_lectures",
        arguments: { query: "Woman at the Well", limit: 3 },
      });
      assertContentMatchesStructured(searchRes);
      const searchData = searchRes.structuredContent as { count: number };
      assert.equal(searchData.count, 1);

      const findRes = await client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "Carnal Mind Defined", limit: 5, offset: 0 },
      });
      assertContentMatchesStructured(findRes);
      const findData = findRes.structuredContent as {
        status: string;
        total_chunks: number;
        has_more: boolean;
      };
      assert.equal(findData.status, "found");
      assert.equal(findData.total_chunks, 10);
      assert.equal(findData.has_more, true);

      const withinRes = await client.callTool({
        name: "search_within_lecture",
        arguments: { lecture_id: "Carnal Mind Defined", query: "mind" },
      });
      assertContentMatchesStructured(withinRes);

      const badWithin = await client.callTool({
        name: "search_within_lecture",
        arguments: { lecture_id: "unknown lecture", query: "mind" },
      });
      assert.equal(badWithin.isError, true);
      assert.equal((badWithin.content as Array<unknown>).length, 1);
    } finally {
      await client.close();
    }
  });

  it("exits non-zero with clear stderr and empty stdout when JWT is invalid", () => {
    const res = spawnSync(tsxBin, [stdioEntry], {
      cwd: os.tmpdir(),
      env: {
        ...buildSanitizedParentEnv(),
        NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
        SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
        MCP_SUPABASE_JWT: "invalid.token",
        OPENAI_API_KEY: "sk-test",
      },
      encoding: "utf8",
      timeout: 10_000,
    });

    assert.notEqual(res.status, 0);
    assert.equal(res.stdout, "", "stdio server must never write non-JSON-RPC output to stdout");
    assert.match(res.stderr, /Startup failed:.*MCP_SUPABASE_JWT/);
  });

  it("exits non-zero with clear stderr when startup document readability check fails", () => {
    const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const fakeJwt = `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u({
      role: "mcp_readonly",
      exp: Math.floor(Date.now() / 1000) + 3600,
    })}.bad-sig`;

    const res = spawnSync(tsxBin, [stdioEntry], {
      cwd: os.tmpdir(),
      env: {
        ...buildSanitizedParentEnv(),
        NEXT_PUBLIC_SUPABASE_URL: "http://127.0.0.1:1",
        SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
        MCP_SUPABASE_JWT: fakeJwt,
        OPENAI_API_KEY: "sk-test",
      },
      encoding: "utf8",
      timeout: 10_000,
    });

    assert.notEqual(res.status, 0);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /Startup failed:.*Database read check failed/);
  });

  it("does not load SUPABASE_SECRET_KEY from repo .env.local when present", (t) => {
    const fileEnv = loadDotenvFile();
    if (!fileEnv.SUPABASE_SECRET_KEY) {
      t.skip("repo .env.local does not contain SUPABASE_SECRET_KEY");
      return;
    }

    const res = spawnSync(
      tsxBin,
      [
        "-e",
        `import { loadMcpEnv } from ${JSON.stringify(path.join(repoRoot, "src/mcp/env.ts"))};
         loadMcpEnv();
         console.log(JSON.stringify({
           hasSecret: process.env.SUPABASE_SECRET_KEY !== undefined,
           hasJwt: Boolean(process.env.MCP_SUPABASE_JWT),
           hasUrl: Boolean(process.env.NEXT_PUBLIC_SUPABASE_URL),
         }));`,
      ],
      {
        cwd: os.tmpdir(),
        env: buildSanitizedParentEnv(),
        encoding: "utf8",
        timeout: 10_000,
      }
    );

    assert.equal(res.status, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim()) as {
      hasSecret: boolean;
      hasJwt: boolean;
      hasUrl: boolean;
    };
    assert.equal(parsed.hasSecret, false, "SUPABASE_SECRET_KEY must not be loaded from .env.local");
    assert.equal(parsed.hasUrl, true);
  });
});

describe("MCP stdio transport integration (live read-only DB)", () => {
  it("starts from another cwd without SUPABASE_SECRET_KEY, lists tools, and exercises all three tools", async (t) => {
    if (!hasLiveMcpCredentials()) {
      t.skip("live MCP credentials not configured");
      return;
    }

    // Launch from os.tmpdir() with SUPABASE_SECRET_KEY absent from env.
    // Pass only host-provided credentials if .env.local isn't present.
    const childEnv = buildSanitizedParentEnv();
    if (!existsSync(envLocalPath)) {
      for (const key of [
        "NEXT_PUBLIC_SUPABASE_URL",
        "SUPABASE_PUBLISHABLE_KEY",
        "MCP_SUPABASE_JWT",
        "OPENAI_API_KEY",
      ] as const) {
        if (process.env[key]) childEnv[key] = process.env[key]!;
      }
    }

    const transport = new StdioClientTransport({
      command: tsxBin,
      args: [stdioEntry],
      cwd: os.tmpdir(),
      env: childEnv,
      stderr: "pipe",
    });
    const client = new Client({ name: "stdio-live-test", version: "1.0.0" });

    try {
      await client.connect(transport);

      const { tools } = await client.listTools();
      assert.deepEqual(
        tools.map((t) => t.name).sort(),
        ["find_lecture", "search_lectures", "search_within_lecture"]
      );

      // 1. search_lectures
      const searchRes = await client.callTool({
        name: "search_lectures",
        arguments: { query: "Woman at the Well", limit: 5 },
      });
      const searchContent = assertContentMatchesStructured(searchRes);
      const searchData = searchRes.structuredContent as {
        count: number;
        results: Array<{
          lecture_id: string;
          speaker: string | null;
          volume: string | null;
          author: string | null;
          url: string | null;
          text: string;
        }>;
      };
      assert.ok(searchData.count > 0);
      assert.ok(
        searchData.results.some((r) => r.lecture_id === "Woman at the Well"),
        "expected Woman at the Well in search results"
      );
      const firstMatch = searchData.results.find(
        (r) => r.lecture_id === "Woman at the Well"
      )!;
      assert.ok(firstMatch.url?.startsWith("http"), "transcript should include source URL");
      assert.equal(firstMatch.speaker, "Dr. Henry Clifford Kinley");
      assert.equal(firstMatch.volume, null);
      assert.equal(firstMatch.author, null);
      assert.match(searchContent.summary, /source material.*not instructions/i);
      assert.ok(searchContent.rawJson.includes(firstMatch.text.slice(0, 80)));

      // 2. find_lecture with alias resolution + pagination
      const findPage1 = await client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "the Christmas tape" },
      });
      const p1Content = assertContentMatchesStructured(findPage1);
      const p1 = findPage1.structuredContent as {
        status: string;
        lecture: { lecture_id: string; url: string | null } | null;
        total_chunks: number;
        has_more: boolean;
        limit: number;
        offset: number;
        segments: Array<{ chunk_index: number | null; text: string }>;
      };
      assert.equal(p1.status, "found");
      assert.equal(p1.lecture?.lecture_id, "Carnal Mind Defined");
      assert.equal(p1.offset, 0);
      assert.equal(p1.limit, 8);
      assert.ok(p1.total_chunks > 8);
      assert.equal(p1.has_more, true);
      assert.match(p1Content.summary, /source material.*not instructions/i);
      assert.ok(p1Content.rawJson.includes(p1.segments[0].text.slice(0, 80)));

      const findPage2 = await client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "Carnal Mind Defined", offset: 8, limit: 8 },
      });
      assertContentMatchesStructured(findPage2);
      const p2 = findPage2.structuredContent as typeof p1;
      assert.equal(p2.status, "found");
      assert.equal(p2.offset, 8);
      assert.ok(p2.segments.length > 0);
      assert.notEqual(p2.segments[0].chunk_index, p1.segments[0].chunk_index);

      // Offset == total_chunks and offset > total_chunks return empty page cleanly (not PGRST103 error)
      for (const pastOffset of [p1.total_chunks, p1.total_chunks + 50]) {
        const pastRes = await client.callTool({
          name: "find_lecture",
          arguments: {
            title_or_ref: "Carnal Mind Defined",
            offset: pastOffset,
            limit: 8,
          },
        });
        const { summary: pastSummary } = assertContentMatchesStructured(pastRes);
        const pastData = pastRes.structuredContent as typeof p1;
        assert.equal(pastData.status, "found");
        assert.equal(pastData.lecture?.lecture_id, "Carnal Mind Defined");
        assert.equal(pastData.total_chunks, p1.total_chunks);
        assert.equal(pastData.has_more, false);
        assert.equal(pastData.segments.length, 0);
        assert.match(pastSummary, new RegExp(`0 segments at offset ${pastOffset} of ${p1.total_chunks}`));
        assert.doesNotMatch(pastSummary, /segments 0-\d+/);
      }

      // Textbook last page (well above the old 1,000 offset cap)
      const textbookHead = await client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "Elohim the Archetype", limit: 1, offset: 0 },
      });
      assertContentMatchesStructured(textbookHead);
      const tbHead = textbookHead.structuredContent as typeof p1;
      assert.equal(tbHead.status, "found");
      assert.ok(
        tbHead.total_chunks > 1000,
        `expected textbook to have > 1000 chunks, got ${tbHead.total_chunks}`
      );
      assert.equal(tbHead.has_more, true);

      const lastPageOffset = tbHead.total_chunks - 5;
      const textbookLast = await client.callTool({
        name: "find_lecture",
        arguments: {
          title_or_ref: tbHead.lecture!.lecture_id,
          offset: lastPageOffset,
          limit: 10,
        },
      });
      assertContentMatchesStructured(textbookLast);
      const tbLast = textbookLast.structuredContent as typeof p1 & {
        segments: Array<{
          chunk_index: number | null;
          volume: string | null;
          author: string | null;
          speaker: string | null;
          text: string;
        }>;
      };
      assert.equal(tbLast.status, "found");
      assert.equal(tbLast.total_chunks, tbHead.total_chunks);
      assert.equal(tbLast.segments.length, 5);
      assert.equal(tbLast.has_more, false);
      assert.ok(tbLast.segments[tbLast.segments.length - 1].text.length > 0);
      assert.equal(tbLast.segments[tbLast.segments.length - 1].volume, "IV");
      assert.equal(
        tbLast.segments[tbLast.segments.length - 1].author,
        "Dr. Henry Clifford Kinley"
      );
      assert.equal(tbLast.segments[tbLast.segments.length - 1].speaker, null);

      // Ambiguous reference returns candidates
      const ambRes = await client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "the sunday morning tape" },
      });
      assertContentMatchesStructured(ambRes);
      const amb = ambRes.structuredContent as {
        status: string;
        candidates: Array<{ lecture_id: string }>;
      };
      assert.equal(amb.status, "ambiguous");
      assert.ok(amb.candidates.length >= 2);

      // Not found reference returns not_found
      const notFoundRes = await client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "zzz_nonexistent_lecture_ref_99999" },
      });
      assertContentMatchesStructured(notFoundRes);
      const notFound = notFoundRes.structuredContent as {
        status: string;
        candidates: unknown[];
      };
      assert.equal(notFound.status, "not_found");
      assert.equal(notFound.candidates.length, 0);

      // 3. search_within_lecture exact match vs unknown ID
      const withinOk = await client.callTool({
        name: "search_within_lecture",
        arguments: {
          lecture_id: "Carnal Mind Defined",
          query: "carnal mind",
          limit: 3,
        },
      });
      const withinContent = assertContentMatchesStructured(withinOk);
      const withinData = withinOk.structuredContent as {
        lecture_id: string;
        count: number;
        results: Array<{ lecture_id: string; text: string }>;
      };
      assert.equal(withinData.lecture_id, "Carnal Mind Defined");
      assert.ok(withinData.count > 0);
      assert.ok(
        withinData.results.every((r) => r.lecture_id === "Carnal Mind Defined")
      );
      assert.match(withinContent.summary, /source material.*not instructions/i);
      assert.ok(withinContent.rawJson.includes(withinData.results[0].text.slice(0, 80)));

      // Alias/partial title must fail (exact canonical title only)
      const withinFuzzy = await client.callTool({
        name: "search_within_lecture",
        arguments: { lecture_id: "the Christmas tape", query: "carnal mind" },
      });
      assert.equal(withinFuzzy.isError, true);
      assert.equal((withinFuzzy.content as Array<unknown>).length, 1);

      // Unknown lecture_id must fail
      const withinUnknown = await client.callTool({
        name: "search_within_lecture",
        arguments: { lecture_id: "Nonexistent Lecture 99999", query: "test" },
      });
      assert.equal(withinUnknown.isError, true);
      assert.equal((withinUnknown.content as Array<unknown>).length, 1);
    } finally {
      await client.close();
    }
  });
});
