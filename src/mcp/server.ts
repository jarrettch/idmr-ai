import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  DocumentNotFoundError,
  isTimeoutError,
  type RetrievalClient,
} from "../lib/retrieval-core";
import {
  FIND_LECTURE_DEFAULT_LIMIT,
  SEARCH_LECTURES_DEFAULT_LIMIT,
  SEARCH_WITHIN_DEFAULT_LIMIT,
  UNTRUSTED_DATA_NOTE,
  findLectureInputShape,
  findLectureOutputShape,
  searchLecturesInputShape,
  searchLecturesOutputShape,
  searchWithinLectureInputShape,
  searchWithinLectureOutputShape,
  summarizeFindLecture,
  summarizeSearchResults,
  toLectureSummary,
  toSegmentOutput,
} from "./schemas";

export const MCP_SERVER_NAME = "idmr-ai";
export const MCP_SERVER_VERSION = "1.0.0";
const DEFAULT_RPC_TIMEOUT_MS = 15_000;

export interface CreateMcpServerDeps {
  retrieval: Pick<
    RetrievalClient,
    "searchByContent" | "findDocument" | "searchWithinDocument"
  >;
  timeoutMs?: number;
  onError?: (toolName: string, err: unknown) => void;
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

function toSafeToolError(
  toolName: string,
  err: unknown,
  onError?: (toolName: string, err: unknown) => void
) {
  if (err instanceof DocumentNotFoundError) {
    return {
      isError: true as const,
      content: [
        {
          type: "text" as const,
          text: `Unknown lecture_id "${err.lectureId}". Call find_lecture first to look up an exact canonical lecture_id.`,
        },
      ],
    };
  }

  onError?.(toolName, err);

  const isTimeout = isTimeoutError(err);

  const message = isTimeout
    ? `Tool "${toolName}" timed out waiting for the retrieval backend. Retry or narrow the query.`
    : `Tool "${toolName}" failed due to an internal retrieval error. Check server logs for details.`;

  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

/**
 * Build a successful MCP tool response with a short summary in `content[0]`,
 * the exact serialized structured payload in `content[1]` (for clients such as
 * Claude Desktop that pass only `content` to the model), and the same object in
 * `structuredContent` so the two cannot drift.
 */
function toToolSuccessResult<T extends Record<string, unknown>>(
  summary: string,
  structuredContent: T
) {
  return {
    content: [
      { type: "text" as const, text: summary },
      { type: "text" as const, text: JSON.stringify(structuredContent) },
    ],
    structuredContent,
  };
}

/**
 * Transport-agnostic MCP server exposing read-only IDMR lecture retrieval.
 * Connect to StdioServerTransport (or Streamable HTTP / InMemoryTransport).
 */
export function createMcpServer(deps: CreateMcpServerDeps): McpServer {
  const timeoutMs = deps.timeoutMs ?? DEFAULT_RPC_TIMEOUT_MS;
  const onError =
    deps.onError ??
    ((toolName, err) => {
      const detail = err instanceof Error ? err.message : String(err);
      console.error(`[idmr-ai mcp] ${toolName} failed: ${detail}`);
    });

  const server = new McpServer(
    { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
    { maxToolInputElements: 20 }
  );

  server.registerTool(
    "search_lectures",
    {
      title: "Search IDMR Lectures",
      description:
        "Hybrid search across all 98 IDMR lecture transcripts and the textbook Elohim the Archetype. " +
        "Fuses semantic similarity, full-text relevance, and title similarity, capping each document to 3 passages. " +
        "Returns segments with lecture_id, title, source URL (for transcripts), and passage text for citation. " +
        UNTRUSTED_DATA_NOTE,
      inputSchema: searchLecturesInputShape,
      outputSchema: searchLecturesOutputShape,
      annotations: {
        title: "Search IDMR Lectures",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ query, limit }) => {
      try {
        const effectiveLimit = limit ?? SEARCH_LECTURES_DEFAULT_LIMIT;
        const chunks = await deps.retrieval.searchByContent(query, {
          limit: effectiveLimit,
          throwOnError: true,
          timeoutMs,
        });
        const results = chunks.map(toSegmentOutput);
        const structuredContent = {
          query,
          count: results.length,
          results,
        };
        return toToolSuccessResult(
          summarizeSearchResults(query, results),
          structuredContent
        );
      } catch (err) {
        return toSafeToolError("search_lectures", err, onError);
      }
    }
  );

  server.registerTool(
    "find_lecture",
    {
      title: "Find IDMR Lecture",
      description:
        "Look up a specific lecture or the textbook by title, alternate name, catalog code, or date reference. " +
        "Returns sequential passages with pagination (total_chunks, has_more, offset, limit) and canonical lecture_id. " +
        "When a reference is ambiguous, returns candidate lecture_ids instead of guessing. " +
        UNTRUSTED_DATA_NOTE,
      inputSchema: findLectureInputShape,
      outputSchema: findLectureOutputShape,
      annotations: {
        title: "Find IDMR Lecture",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ title_or_ref, limit, offset }) => {
      try {
        const effectiveLimit = limit ?? FIND_LECTURE_DEFAULT_LIMIT;
        const effectiveOffset = offset ?? 0;
        const lookup = await deps.retrieval.findDocument(title_or_ref, {
          limit: effectiveLimit,
          offset: effectiveOffset,
          throwOnError: true,
          timeoutMs,
        });

        const structuredContent =
          lookup.status === "found"
            ? {
                query: title_or_ref,
                status: "found" as const,
                lecture: toLectureSummary(lookup.document),
                candidates: [],
                offset: lookup.offset,
                limit: lookup.limit,
                total_chunks: lookup.totalChunks,
                has_more: lookup.hasMore,
                segments: lookup.chunks.map(toSegmentOutput),
              }
            : lookup.status === "ambiguous"
              ? {
                  query: title_or_ref,
                  status: "ambiguous" as const,
                  lecture: null,
                  candidates: lookup.candidates.map(toLectureSummary),
                  offset: effectiveOffset,
                  limit: effectiveLimit,
                  total_chunks: 0,
                  has_more: false,
                  segments: [],
                }
              : {
                  query: title_or_ref,
                  status: "not_found" as const,
                  lecture: null,
                  candidates: [],
                  offset: effectiveOffset,
                  limit: effectiveLimit,
                  total_chunks: 0,
                  has_more: false,
                  segments: [],
                };

        return toToolSuccessResult(
          summarizeFindLecture(structuredContent),
          structuredContent
        );
      } catch (err) {
        return toSafeToolError("find_lecture", err, onError);
      }
    }
  );

  server.registerTool(
    "search_within_lecture",
    {
      title: "Search Within IDMR Lecture",
      description:
        "Semantic search restricted to a single lecture or the textbook. " +
        "Requires an exact canonical lecture_id (as returned by find_lecture or search_lectures); unknown lecture_ids return an error with no fuzzy or substring fallback. " +
        UNTRUSTED_DATA_NOTE,
      inputSchema: searchWithinLectureInputShape,
      outputSchema: searchWithinLectureOutputShape,
      annotations: {
        title: "Search Within IDMR Lecture",
        ...READ_ONLY_ANNOTATIONS,
      },
    },
    async ({ lecture_id, query, limit }) => {
      try {
        const effectiveLimit = limit ?? SEARCH_WITHIN_DEFAULT_LIMIT;
        const chunks = await deps.retrieval.searchWithinDocument(
          query,
          lecture_id,
          {
            limit: effectiveLimit,
            exactOnly: true,
            throwOnError: true,
            timeoutMs,
          }
        );
        const results = chunks.map(toSegmentOutput);
        const structuredContent = {
          lecture_id,
          query,
          count: results.length,
          results,
        };
        return toToolSuccessResult(
          summarizeSearchResults(query, results, lecture_id),
          structuredContent
        );
      } catch (err) {
        return toSafeToolError("search_within_lecture", err, onError);
      }
    }
  );

  return server;
}
