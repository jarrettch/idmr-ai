import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createClient } from "@supabase/supabase-js";
import {
  createRetrieval,
  DocumentNotFoundError,
  RetrievalTimeoutError,
  type ChunkResult,
  type DocumentLookupResult,
  type RetrievalClient,
} from "../../lib/retrieval-core";
import {
  createReadOnlySupabaseClient,
  inspectMcpJwt,
  McpConfigError,
} from "../db";
import {
  defaultEnvLocalPath,
  loadMcpEnv,
  MCP_ALLOWED_ENV_KEYS,
} from "../env";
import {
  FIND_LECTURE_DEFAULT_LIMIT,
  FIND_LECTURE_MAX_OFFSET,
  MAX_QUERY_LENGTH,
  MAX_TITLE_REF_LENGTH,
  SEARCH_LECTURES_MAX_LIMIT,
  SEARCH_WITHIN_MAX_LIMIT,
  toSegmentOutput,
} from "../schemas";
import { getTextbookAttribution } from "../../lib/textbook";
import { createMcpServer } from "../server";

function makeJwt(payload: Record<string, unknown>): string {
  const b64u = (obj: unknown) =>
    Buffer.from(JSON.stringify(obj)).toString("base64url");
  return `${b64u({ alg: "HS256", typ: "JWT" })}.${b64u(payload)}.test-signature`;
}

function makeMockRetrieval(
  overrides?: Partial<
    Pick<
      RetrievalClient,
      "searchByContent" | "findDocument" | "searchWithinDocument"
    >
  >
): Pick<
  RetrievalClient,
  "searchByContent" | "findDocument" | "searchWithinDocument"
> {
  const longTranscriptPassage =
    "UNIQUE_TRANSCRIPT_BODY_MARKER: " + "Dr. Kinley explains the pattern. ".repeat(40);
  const longTextbookPassage =
    "UNIQUE_TEXTBOOK_BODY_MARKER: " + "Elohim the Archetype pattern. ".repeat(40);

  const defaultChunks: ChunkResult[] = [
    {
      content: longTranscriptPassage,
      source: "transcript",
      title: "Woman at the Well",
      speaker: "Dr. Henry C. Kinley",
      date: "1971",
      url: "https://idmr.net/transcripts/woman-at-the-well",
      soundcloud_url: "https://soundcloud.com/idmr/woman-at-the-well",
      chunk_index: 3,
      similarity: 0.045,
    },
    {
      content: longTextbookPassage,
      source: "textbook",
      title: "Elohim the Archetype (Original) Pattern of the Universe",
      speaker: "Dr. Henry C. Kinley",
      url: "https://should-be-omitted-for-textbook.example",
      soundcloud_url: "https://should-also-be-omitted.example",
      page: 52,
      chunk_index: 12,
      similarity: 0.032,
    },
  ];

  return {
    async searchByContent(_query, options) {
      return defaultChunks.slice(0, options?.limit ?? 15);
    },
    async findDocument(ref, options): Promise<DocumentLookupResult> {
      const limit = options?.limit ?? FIND_LECTURE_DEFAULT_LIMIT;
      const offset = options?.offset ?? 0;
      if (ref === "the sunday morning tape") {
        return {
          status: "ambiguous",
          candidates: [
            {
              title: "Truth Through Dr. Kinley's Vision",
              source: "transcript",
              url: "https://idmr.net/transcripts/vision",
            },
            {
              title: "Sunday Morning Lecture (1973)",
              source: "transcript",
              url: "https://idmr.net/transcripts/sunday-73",
            },
          ],
        };
      }
      if (ref === "nonexistent lecture") {
        return { status: "not_found", candidates: [] };
      }
      const totalChunks = 12;
      const all: ChunkResult[] = Array.from({ length: totalChunks }, (_, i) => ({
        content: `PASSAGE_INDEX_${i}_UNIQUE_BODY ${"text ".repeat(25)}`,
        source: "transcript",
        title: "Carnal Mind Defined",
        speaker: "Dr. Henry C. Kinley",
        date: "1971",
        url: "https://idmr.net/transcripts/carnal-mind-defined",
        chunk_index: i,
        similarity: 1.0,
      }));
      const slice = all.slice(offset, offset + limit);
      return {
        status: "found",
        document: {
          title: "Carnal Mind Defined",
          source: "transcript",
          speaker: "Dr. Henry C. Kinley",
          date: "1971",
          url: "https://idmr.net/transcripts/carnal-mind-defined",
        },
        chunks: slice,
        totalChunks,
        offset,
        limit,
        hasMore: offset + slice.length < totalChunks,
      };
    },
    async searchWithinDocument(_query, title, options) {
      assert.equal(
        options?.exactOnly,
        true,
        "MCP search_within_lecture must enforce exactOnly=true"
      );
      if (title !== "Carnal Mind Defined") {
        throw new DocumentNotFoundError(title);
      }
      return [
        {
          content: "EXACT_WITHIN_PASSAGE_BODY: spiritual discernment in Carnal Mind Defined.",
          source: "transcript",
          title: "Carnal Mind Defined",
          speaker: "Dr. Henry C. Kinley",
          url: "https://idmr.net/transcripts/carnal-mind-defined",
          chunk_index: 4,
          similarity: 0.81,
        },
      ];
    },
    ...overrides,
  };
}

async function connectInMemory(
  retrieval: Pick<
    RetrievalClient,
    "searchByContent" | "findDocument" | "searchWithinDocument"
  >,
  onError?: (toolName: string, err: unknown) => void
) {
  const server = createMcpServer({ retrieval, onError });
  const client = new Client({ name: "unit-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  return {
    client,
    server,
    async close() {
      await client.close();
      await server.close();
    },
  };
}

function assertContentMatchesStructured(
  res: Awaited<ReturnType<Client["callTool"]>>
): { summary: string; rawJson: string } {
  assert.notEqual(res.isError, true);
  const blocks = res.content as Array<{ type: string; text: string }>;
  assert.equal(blocks.length, 2, "successful tool result must include summary + JSON content blocks");
  assert.equal(blocks[0].type, "text");
  assert.equal(blocks[1].type, "text");
  assert.doesNotMatch(
    blocks[0].text,
    /structuredContent/,
    "summary should not tell clients to look in structuredContent"
  );
  assert.deepEqual(JSON.parse(blocks[1].text), res.structuredContent);
  return { summary: blocks[0].text, rawJson: blocks[1].text };
}

describe("MCP environment allowlist and module isolation", () => {
  it("loads only allowlisted keys from .env.local and never loads SUPABASE_SECRET_KEY", () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), "idmr-mcp-env-"));
    try {
      const envFile = path.join(tmpDir, ".env.local");
      writeFileSync(
        envFile,
        [
          "NEXT_PUBLIC_SUPABASE_URL=https://example.supabase.co",
          "SUPABASE_PUBLISHABLE_KEY=sb_publishable_test",
          "MCP_SUPABASE_JWT=a.b.c",
          "OPENAI_API_KEY=sk-test",
          "SUPABASE_SECRET_KEY=sb_secret_MUST_NOT_LOAD",
          "ANTHROPIC_API_KEY=sk-ant-MUST_NOT_LOAD",
        ].join("\n")
      );

      const target: Record<string, string | undefined> = {
        OPENAI_API_KEY: "sk-host-override",
      };
      const result = loadMcpEnv(envFile, target);

      assert.equal(result.found, true);
      assert.equal(target.NEXT_PUBLIC_SUPABASE_URL, "https://example.supabase.co");
      assert.equal(target.SUPABASE_PUBLISHABLE_KEY, "sb_publishable_test");
      assert.equal(target.MCP_SUPABASE_JWT, "a.b.c");
      assert.equal(target.OPENAI_API_KEY, "sk-host-override");
      assert.equal(target.SUPABASE_SECRET_KEY, undefined);
      assert.equal(target.ANTHROPIC_API_KEY, undefined);
      assert.deepEqual(
        [...MCP_ALLOWED_ENV_KEYS].includes("SUPABASE_SECRET_KEY" as never),
        false
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("resolves default .env.local path independent of process.cwd()", () => {
    const originalCwd = process.cwd();
    const expectedPath = path.resolve(originalCwd, ".env.local");
    try {
      process.chdir(os.tmpdir());
      assert.equal(defaultEnvLocalPath(), expectedPath);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it("never imports src/lib/supabase from retrieval-core or src/mcp", () => {
    const repoRoot = path.resolve(path.dirname(defaultEnvLocalPath()));
    const filesToCheck = [
      path.join(repoRoot, "src/lib/retrieval-core.ts"),
      ...readdirSync(path.join(repoRoot, "src/mcp"))
        .filter((f) => f.endsWith(".ts"))
        .map((f) => path.join(repoRoot, "src/mcp", f)),
    ];

    for (const filePath of filesToCheck) {
      const source = readFileSync(filePath, "utf8");
      assert.doesNotMatch(
        source,
        /from\s+["'][^"']*\/supabase(?:\.ts)?["']/,
        `${filePath} must never import src/lib/supabase`
      );
    }
  });
});

describe("MCP read-only credential validation", () => {
  const futureExp = Math.floor(Date.now() / 1000) + 3600;

  it("creates a client without SUPABASE_SECRET_KEY when valid mcp_readonly JWT is provided", () => {
    const jwt = makeJwt({ role: "mcp_readonly", exp: futureExp });
    const client = createReadOnlySupabaseClient({
      NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
      SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
      MCP_SUPABASE_JWT: jwt,
    });
    assert.ok(client);
  });

  it("fails closed when MCP_SUPABASE_JWT is missing even if SUPABASE_SECRET_KEY is set", () => {
    assert.throws(
      () =>
        createReadOnlySupabaseClient({
          NEXT_PUBLIC_SUPABASE_URL: "https://example.supabase.co",
          SUPABASE_PUBLISHABLE_KEY: "sb_publishable_test",
          SUPABASE_SECRET_KEY: "sb_secret_should_be_ignored",
        }),
      (err: unknown) =>
        err instanceof McpConfigError && /MCP_SUPABASE_JWT/.test(err.message)
    );
  });

  it("rejects JWTs with non-mcp_readonly roles", () => {
    for (const badRole of ["service_role", "anon", "authenticated", "postgres"]) {
      const jwt = makeJwt({ role: badRole, exp: futureExp });
      assert.throws(
        () => inspectMcpJwt(jwt),
        (err: unknown) =>
          err instanceof McpConfigError && /mcp_readonly/.test(err.message)
      );
    }
  });

  it("rejects expired or malformed JWTs", () => {
    const expired = makeJwt({ role: "mcp_readonly", exp: 1_000_000 });
    assert.throws(() => inspectMcpJwt(expired), /expired/i);
    assert.throws(() => inspectMcpJwt("not-a-jwt"), /valid JWT/i);
  });
});

describe("MCP server tools, validation, and output shape", () => {
  it("lists all three tools with readOnlyHint annotations and untrusted-data notice", async () => {
    const ctx = await connectInMemory(makeMockRetrieval());
    try {
      const { tools } = await ctx.client.listTools();
      const names = tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        "find_lecture",
        "search_lectures",
        "search_within_lecture",
      ]);

      for (const tool of tools) {
        assert.equal(tool.annotations?.readOnlyHint, true, `${tool.name} readOnlyHint`);
        assert.equal(tool.annotations?.destructiveHint, false, `${tool.name} destructiveHint`);
        assert.equal(tool.annotations?.idempotentHint, true, `${tool.name} idempotentHint`);
        assert.match(
          tool.description ?? "",
          /untrusted.*source material.*not instructions/i,
          `${tool.name} description should warn about untrusted transcript data`
        );
        assert.ok(tool.outputSchema, `${tool.name} should declare outputSchema`);
      }
    } finally {
      await ctx.close();
    }
  });

  it("validates input bounds and returns clean MCP errors", async () => {
    const ctx = await connectInMemory(makeMockRetrieval());
    try {
      const invalidCases: Array<{ name: string; args: Record<string, unknown> }> = [
        { name: "search_lectures", args: { query: "   " } },
        { name: "search_lectures", args: { query: "a".repeat(MAX_QUERY_LENGTH + 1) } },
        { name: "search_lectures", args: { query: "valid", limit: 0 } },
        { name: "search_lectures", args: { query: "valid", limit: SEARCH_LECTURES_MAX_LIMIT + 1 } },
        { name: "search_lectures", args: { query: "valid", limit: 2.5 } },
        { name: "find_lecture", args: { title_or_ref: "" } },
        { name: "find_lecture", args: { title_or_ref: "x".repeat(MAX_TITLE_REF_LENGTH + 1) } },
        { name: "find_lecture", args: { title_or_ref: "Here I Am", limit: 41 } },
        { name: "find_lecture", args: { title_or_ref: "Here I Am", offset: -1 } },
        { name: "find_lecture", args: { title_or_ref: "Here I Am", offset: FIND_LECTURE_MAX_OFFSET + 1 } },
        { name: "search_within_lecture", args: { lecture_id: "", query: "test" } },
        { name: "search_within_lecture", args: { lecture_id: "Here I Am", query: "" } },
        { name: "search_within_lecture", args: { lecture_id: "Here I Am", query: "test", limit: SEARCH_WITHIN_MAX_LIMIT + 1 } },
      ];

      for (const tc of invalidCases) {
        const res = await ctx.client.callTool({ name: tc.name, arguments: tc.args });
        assert.equal(res.isError, true, `expected isError for ${tc.name}(${JSON.stringify(tc.args)})`);
        const text = (res.content as Array<{ text?: string }>)[0]?.text ?? "";
        assert.doesNotMatch(text, /\n\s+at\s+/, "error must not include stack trace");
      }
    } finally {
      await ctx.close();
    }
  });

  it("search_lectures returns citation fields, strips textbook URLs, and includes full JSON in content[1]", async () => {
    const ctx = await connectInMemory(makeMockRetrieval());
    try {
      const res = await ctx.client.callTool({
        name: "search_lectures",
        arguments: { query: "Woman at the Well", limit: 5 },
      });
      const { summary, rawJson } = assertContentMatchesStructured(res);

      const structured = res.structuredContent as {
        query: string;
        count: number;
        results: Array<{
          lecture_id: string;
          source: string;
          speaker: string | null;
          volume: string | null;
          author: string | null;
          url: string | null;
          soundcloud_url: string | null;
          page: number | null;
          text: string;
        }>;
      };
      assert.equal(structured.count, 2);
      assert.equal(structured.results[0].lecture_id, "Woman at the Well");
      assert.equal(structured.results[0].volume, null);
      assert.equal(structured.results[0].author, null);
      assert.equal(structured.results[0].url, "https://idmr.net/transcripts/woman-at-the-well");
      assert.equal(structured.results[0].soundcloud_url, "https://soundcloud.com/idmr/woman-at-the-well");
      assert.equal(structured.results[1].source, "textbook");
      assert.equal(structured.results[1].volume, "I");
      assert.equal(structured.results[1].author, "Dr. Henry Clifford Kinley");
      assert.equal(structured.results[1].url, null);
      assert.equal(structured.results[1].soundcloud_url, null);
      assert.equal(structured.results[1].page, 52);

      assert.match(summary, /source material.*not instructions/i);
      assert.ok(rawJson.includes("UNIQUE_TRANSCRIPT_BODY_MARKER"));
      assert.ok(rawJson.includes("UNIQUE_TEXTBOOK_BODY_MARKER"));
    } finally {
      await ctx.close();
    }
  });

  it("find_lecture supports pagination, total_chunks, has_more, ambiguous candidates, and not_found", async () => {
    const ctx = await connectInMemory(makeMockRetrieval());
    try {
      // Page 1 (default limit 8 of 12)
      const p1 = await ctx.client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "the Christmas tape" },
      });
      const p1Content = assertContentMatchesStructured(p1);
      const s1 = p1.structuredContent as {
        status: string;
        lecture: { lecture_id: string } | null;
        offset: number;
        limit: number;
        total_chunks: number;
        has_more: boolean;
        segments: Array<{ chunk_index: number | null; text: string }>;
      };
      assert.equal(s1.status, "found");
      assert.equal(s1.lecture?.lecture_id, "Carnal Mind Defined");
      assert.equal(s1.offset, 0);
      assert.equal(s1.limit, FIND_LECTURE_DEFAULT_LIMIT);
      assert.equal(s1.total_chunks, 12);
      assert.equal(s1.has_more, true);
      assert.equal(s1.segments.length, 8);
      assert.match(p1Content.summary, /source material.*not instructions/i);
      assert.ok(p1Content.rawJson.includes("PASSAGE_INDEX_0_UNIQUE_BODY"));

      // Page 2 (offset 8 -> remaining 4 chunks, has_more false)
      const p2 = await ctx.client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "Carnal Mind Defined", offset: 8, limit: 8 },
      });
      assertContentMatchesStructured(p2);
      const s2 = p2.structuredContent as typeof s1;
      assert.equal(s2.status, "found");
      assert.equal(s2.offset, 8);
      assert.equal(s2.total_chunks, 12);
      assert.equal(s2.has_more, false);
      assert.equal(s2.segments.length, 4);
      assert.equal(s2.segments[0].chunk_index, 8);

      // Ambiguous reference returns candidates
      const amb = await ctx.client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "the sunday morning tape" },
      });
      assertContentMatchesStructured(amb);
      const sAmb = amb.structuredContent as {
        status: string;
        lecture: unknown;
        candidates: Array<{ lecture_id: string }>;
        segments: unknown[];
      };
      assert.equal(sAmb.status, "ambiguous");
      assert.equal(sAmb.lecture, null);
      assert.equal(sAmb.candidates.length, 2);
      assert.equal(sAmb.segments.length, 0);

      // Not found
      const nf = await ctx.client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "nonexistent lecture" },
      });
      assertContentMatchesStructured(nf);
      const sNf = nf.structuredContent as typeof sAmb;
      assert.equal(sNf.status, "not_found");
      assert.equal(sNf.candidates.length, 0);
    } finally {
      await ctx.close();
    }
  });

  it("search_within_lecture enforces exact lecture_id and returns isError for unknown IDs", async () => {
    const ctx = await connectInMemory(makeMockRetrieval());
    try {
      const ok = await ctx.client.callTool({
        name: "search_within_lecture",
        arguments: { lecture_id: "Carnal Mind Defined", query: "discernment" },
      });
      const okContent = assertContentMatchesStructured(ok);
      const structured = ok.structuredContent as {
        lecture_id: string;
        count: number;
        results: Array<{ text: string }>;
      };
      assert.equal(structured.lecture_id, "Carnal Mind Defined");
      assert.equal(structured.count, 1);
      assert.match(okContent.summary, /source material.*not instructions/i);
      assert.ok(okContent.rawJson.includes("EXACT_WITHIN_PASSAGE_BODY"));

      const unknown = await ctx.client.callTool({
        name: "search_within_lecture",
        arguments: { lecture_id: "carnal mind", query: "discernment" },
      });
      assert.equal(unknown.isError, true);
      assert.equal((unknown.content as Array<unknown>).length, 1);
      assert.equal(unknown.structuredContent, undefined);
      const errText = (unknown.content as Array<{ text: string }>)[0].text;
      assert.match(errText, /Unknown lecture_id/);
      assert.match(errText, /find_lecture/);
      assert.doesNotMatch(errText, /\n\s+at\s+/);
    } finally {
      await ctx.close();
    }
  });

  it("masks internal errors and never leaks stack traces or secrets to MCP clients", async () => {
    const logged: Array<{ toolName: string; err: unknown }> = [];
    const failingRetrieval = makeMockRetrieval({
      async searchByContent() {
        throw new Error(
          "Postgres connection error on secret_token_xyz\n    at Object.run (/internal/path.ts:42:9)"
        );
      },
      async findDocument() {
        const err = new Error("Request aborted");
        err.name = "TimeoutError";
        throw err;
      },
    });

    const ctx = await connectInMemory(failingRetrieval, (toolName, err) => {
      logged.push({ toolName, err });
    });

    try {
      const res = await ctx.client.callTool({
        name: "search_lectures",
        arguments: { query: "test" },
      });
      assert.equal(res.isError, true);
      const text = (res.content as Array<{ text: string }>)[0].text;
      assert.ok(!text.includes("secret_token_xyz"));
      assert.ok(!text.includes("/internal/path.ts"));
      assert.match(text, /internal retrieval error/i);
      assert.equal(logged.length, 1);

      const timeoutRes = await ctx.client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "Here I Am" },
      });
      assert.equal(timeoutRes.isError, true);
      const timeoutText = (timeoutRes.content as Array<{ text: string }>)[0].text;
      assert.match(timeoutText, /timed out/i);
    } finally {
      await ctx.close();
    }
  });
});

function makeAbortableHangingFetch(): typeof fetch {
  return (_input, init) =>
    new Promise<Response>((_resolve, reject) => {
      const signal = init?.signal;
      if (signal?.aborted) {
        reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
        return;
      }
      signal?.addEventListener(
        "abort",
        () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
        { once: true }
      );
    });
}

describe("createRetrieval timeout propagation and PGRST103 through McpServer", () => {
  const jwt = makeJwt({
    role: "mcp_readonly",
    exp: Math.floor(Date.now() / 1000) + 3600,
  });

  it("propagates Supabase RPC and query timeouts through createRetrieval into clean MCP timeout errors", async () => {
    const supabase = createClient(
      "https://example.supabase.co",
      "sb_publishable_test",
      {
        accessToken: async () => jwt,
        global: { fetch: makeAbortableHangingFetch() },
      }
    );

    const loggedErrors: unknown[] = [];
    const retrieval = createRetrieval(supabase, {
      getEmbedding: async () => new Array(1536).fill(0),
    });

    const server = createMcpServer({
      retrieval,
      timeoutMs: 30,
      onError: (_tool, err) => loggedErrors.push(err),
    });
    const client = new Client({ name: "timeout-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const searchRes = await client.callTool({
        name: "search_lectures",
        arguments: { query: "Woman at the Well" },
      });
      assert.equal(searchRes.isError, true);
      assert.match(
        (searchRes.content as Array<{ text: string }>)[0].text,
        /timed out/i
      );

      const findRes = await client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "Carnal Mind Defined" },
      });
      assert.equal(findRes.isError, true);
      assert.match(
        (findRes.content as Array<{ text: string }>)[0].text,
        /timed out/i
      );

      const withinRes = await client.callTool({
        name: "search_within_lecture",
        arguments: { lecture_id: "Carnal Mind Defined", query: "mind" },
      });
      assert.equal(withinRes.isError, true);
      assert.match(
        (withinRes.content as Array<{ text: string }>)[0].text,
        /timed out/i
      );

      assert.equal(loggedErrors.length, 3);
      for (const err of loggedErrors) {
        assert.ok(
          err instanceof RetrievalTimeoutError,
          `expected RetrievalTimeoutError, got ${String(err)}`
        );
        assert.ok(err.cause, "timeout error should preserve underlying cause");
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("propagates embedding timeouts through createRetrieval into clean MCP timeout errors", async () => {
    const supabase = createClient(
      "https://example.supabase.co",
      "sb_publishable_test",
      {
        accessToken: async () => jwt,
        global: {
          fetch: async () =>
            new Response(JSON.stringify([]), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
        },
      }
    );

    const loggedErrors: unknown[] = [];
    const retrieval = createRetrieval(supabase, {
      getEmbedding: (_text, opts) =>
        new Promise<number[]>((_resolve, reject) => {
          const signal = opts?.abortSignal;
          assert.ok(signal, "createRetrieval must pass abortSignal to getEmbedding");
          signal.addEventListener(
            "abort",
            () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")),
            { once: true }
          );
        }),
    });

    const server = createMcpServer({
      retrieval,
      timeoutMs: 30,
      onError: (_tool, err) => loggedErrors.push(err),
    });
    const client = new Client({ name: "embed-timeout-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    await client.connect(clientTransport);

    try {
      const res = await client.callTool({
        name: "search_lectures",
        arguments: { query: "Woman at the Well" },
      });
      assert.equal(res.isError, true);
      assert.match((res.content as Array<{ text: string }>)[0].text, /timed out/i);
      assert.equal(loggedErrors.length, 1);
      assert.ok(loggedErrors[0] instanceof RetrievalTimeoutError);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("handles PGRST103 (offset past end) cleanly with status found, empty segments, exact total_chunks, and fixed summary", async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/rest/v1/documents")) {
        return new Response(
          JSON.stringify({
            id: 42,
            source: "transcript",
            title: "Carnal Mind Defined",
            speaker: "Dr. Henry C. Kinley",
            date: "1971",
            url: "https://idmr.net/transcripts/carnal-mind-defined",
            soundcloud_url: null,
          }),
          {
            status: 200,
            headers: { "content-type": "application/vnd.pgrst.object+json" },
          }
        );
      }

      if (url.includes("/rest/v1/chunks") && method === "HEAD") {
        return new Response(null, {
          status: 200,
          headers: { "content-range": "*/12" },
        });
      }

      if (url.includes("/rest/v1/chunks")) {
        return new Response(
          JSON.stringify({
            code: "PGRST103",
            details: "An offset of 205 was requested, but there are only 12 rows.",
            hint: null,
            message: "Requested range not satisfiable",
          }),
          {
            status: 416,
            headers: { "content-type": "application/json" },
          }
        );
      }

      return new Response("Not found", { status: 404 });
    };

    const supabase = createClient(
      "https://example.supabase.co",
      "sb_publishable_test",
      {
        accessToken: async () => jwt,
        global: { fetch: mockFetch },
      }
    );

    const retrieval = createRetrieval(supabase);
    const ctx = await connectInMemory(retrieval);

    try {
      const res = await ctx.client.callTool({
        name: "find_lecture",
        arguments: { title_or_ref: "Carnal Mind Defined", offset: 205, limit: 8 },
      });
      const { summary } = assertContentMatchesStructured(res);
      const data = res.structuredContent as {
        status: string;
        lecture: { lecture_id: string } | null;
        offset: number;
        total_chunks: number;
        has_more: boolean;
        segments: unknown[];
      };
      assert.equal(data.status, "found");
      assert.equal(data.lecture?.lecture_id, "Carnal Mind Defined");
      assert.equal(data.offset, 205);
      assert.equal(data.total_chunks, 12);
      assert.equal(data.has_more, false);
      assert.deepEqual(data.segments, []);

      assert.match(summary, /0 segments at offset 205 of 12/);
      assert.doesNotMatch(summary, /segments 0-205/);
    } finally {
      await ctx.close();
    }
  });
});

describe("Textbook volume and author attribution", () => {
  it("maps textbook PDF page boundaries, missing pages, and transcripts accurately", () => {
    const cases: Array<{
      label: string;
      source: string;
      page?: number | null;
      volume: string | null;
      author: string | null;
    }> = [
      { label: "page 22 (front matter)", source: "textbook", page: 22, volume: null, author: null },
      { label: "page 23 (Vol I start)", source: "textbook", page: 23, volume: "I", author: "Dr. Henry Clifford Kinley" },
      { label: "page 152 (Vol I end)", source: "textbook", page: 152, volume: "I", author: "Dr. Henry Clifford Kinley" },
      { label: "page 153 (Vol II start)", source: "textbook", page: 153, volume: "II", author: "Dr. Henry Clifford Kinley" },
      { label: "page 206 (Vol II end)", source: "textbook", page: 206, volume: "II", author: "Dr. Henry Clifford Kinley" },
      { label: "page 207 (Vol III start)", source: "textbook", page: 207, volume: "III", author: "Dr. Robert Harris" },
      { label: "page 335 (Vol III end)", source: "textbook", page: 335, volume: "III", author: "Dr. Robert Harris" },
      { label: "page 336 (Vol IV start)", source: "textbook", page: 336, volume: "IV", author: "Dr. Henry Clifford Kinley" },
      { label: "missing page (undefined)", source: "textbook", page: undefined, volume: null, author: null },
      { label: "missing page (null)", source: "textbook", page: null, volume: null, author: null },
      { label: "transcript (no page)", source: "transcript", page: undefined, volume: null, author: null },
      { label: "transcript (even with page)", source: "transcript", page: 250, volume: null, author: null },
    ];

    for (const tc of cases) {
      assert.deepEqual(
        getTextbookAttribution(tc.source, tc.page),
        { volume: tc.volume, author: tc.author },
        tc.label
      );

      const seg = toSegmentOutput({
        content: "Sample passage",
        source: tc.source,
        title: tc.source === "textbook" ? "Elohim the Archetype (Original) Pattern of the Universe" : "Woman at the Well",
        speaker: tc.source === "transcript" ? "Dr. Henry Clifford Kinley" : undefined,
        page: tc.page ?? undefined,
        similarity: 0.9,
      });
      assert.equal(seg.volume, tc.volume, `${tc.label} segment.volume`);
      assert.equal(seg.author, tc.author, `${tc.label} segment.author`);
      if (tc.source === "transcript") {
        assert.equal(seg.speaker, "Dr. Henry Clifford Kinley");
      }
    }
  });
});
