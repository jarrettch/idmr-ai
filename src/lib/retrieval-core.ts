import type { SupabaseClient } from "@supabase/supabase-js";
import { getEmbedding as defaultGetEmbedding } from "./embeddings";
import {
  resolveDocumentReference,
  resolveDocumentTitle,
} from "./resolve-document";

export interface ChunkResult {
  content: string;
  source: string;
  title: string;
  speaker?: string;
  date?: string;
  url?: string;
  soundcloud_url?: string;
  page?: number;
  chunk_index?: number;
  /**
   * Relevance score, display-only. Cosine similarity (0-1) from the vector
   * and title paths; a reciprocal-rank-fusion score (much smaller, ~0.01-0.05)
   * from `searchByContent`. Comparable within one result set, not across them.
   */
  similarity: number;
}

export interface DocumentMetadata {
  title: string;
  source: string;
  speaker?: string;
  date?: string;
  url?: string;
  soundcloud_url?: string;
}

export type DocumentLookupResult =
  | {
      status: "found";
      document: DocumentMetadata;
      chunks: ChunkResult[];
      totalChunks: number;
      offset: number;
      limit: number;
      hasMore: boolean;
    }
  | {
      status: "ambiguous";
      candidates: DocumentMetadata[];
    }
  | {
      status: "not_found";
      candidates: [];
    };

export class DocumentNotFoundError extends Error {
  readonly lectureId: string;

  constructor(lectureId: string) {
    super(`Unknown lecture_id: "${lectureId}"`);
    this.name = "DocumentNotFoundError";
    this.lectureId = lectureId;
  }
}

export class RetrievalTimeoutError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = "TimeoutError";
  }
}

export interface SearchByContentOptions {
  limit?: number;
  embedding?: number[];
  throwOnError?: boolean;
  timeoutMs?: number;
}

export interface SearchByTitleOptions {
  limit?: number;
  offset?: number;
  throwOnError?: boolean;
  timeoutMs?: number;
}

export interface SearchWithinDocumentOptions {
  limit?: number;
  exactOnly?: boolean;
  throwOnError?: boolean;
  timeoutMs?: number;
}

export interface RetrievalDeps {
  getEmbedding?: (
    text: string,
    options?: { abortSignal?: AbortSignal }
  ) => Promise<number[]>;
}

export interface RetrievalClient {
  searchByContent: (
    query: string,
    options?: SearchByContentOptions
  ) => Promise<ChunkResult[]>;
  searchByTitle: (
    ref: string,
    options?: SearchByTitleOptions
  ) => Promise<ChunkResult[]>;
  findDocument: (
    ref: string,
    options?: SearchByTitleOptions
  ) => Promise<DocumentLookupResult>;
  searchWithinDocument: (
    query: string,
    title: string,
    options?: SearchWithinDocumentOptions
  ) => Promise<ChunkResult[]>;
  verifyReadAccess: () => Promise<
    { ok: true; sampleTitle: string } | { ok: false; reason: string }
  >;
}

function escapeIlikePattern(input: string): string {
  return input.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

/**
 * PostgREST reports an unknown RPC as PGRST202 (no matching function in the
 * schema cache). Anything else is a real failure and must not be masked.
 */
function isMissingFunction(error: { code?: string; message?: string }): boolean {
  return (
    error.code === "PGRST202" ||
    /could not find the function/i.test(error.message ?? "")
  );
}

/**
 * PostgREST returns PGRST103 (HTTP 416) when `.range(offset, end)` starts at
 * or past the end of the result set.
 */
function isRangeNotSatisfiable(error: {
  code?: string;
  message?: string;
}): boolean {
  return (
    error.code === "PGRST103" ||
    /requested range not satisfiable/i.test(error.message ?? "")
  );
}

export function isTimeoutError(err: unknown): boolean {
  if (err instanceof RetrievalTimeoutError) return true;
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return true;
    if ("cause" in err && err.cause !== undefined && err.cause !== err) {
      if (isTimeoutError(err.cause)) return true;
    }
  }
  if (typeof err === "object" && err !== null) {
    const rec = err as { code?: unknown; message?: unknown; name?: unknown };
    if (rec.name === "TimeoutError" || rec.name === "AbortError") return true;
    const emptyCode = rec.code === undefined || rec.code === "";
    if (
      emptyCode &&
      typeof rec.message === "string" &&
      /^(TimeoutError|AbortError):/i.test(rec.message)
    ) {
      return true;
    }
  }
  return false;
}

function createTimeoutSignal(timeoutMs?: number): AbortSignal | undefined {
  return timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined;
}

function wrapSupabaseError(
  label: string,
  error: { code?: string; message?: string },
  signal?: AbortSignal
): Error {
  if (signal?.aborted || isTimeoutError(error)) {
    return new RetrievalTimeoutError(
      `${label} timed out: ${error.message ?? "request aborted"}`,
      error
    );
  }
  return new Error(
    `${label} (${error.code || "no-code"}): ${error.message ?? "unknown error"}`,
    { cause: error }
  );
}

function mapDocRow(row: Record<string, unknown>): DocumentMetadata {
  return {
    title: row.title as string,
    source: row.source as string,
    speaker: (row.speaker as string | null) ?? undefined,
    date: (row.date as string | null) ?? undefined,
    url: (row.url as string | null) ?? undefined,
    soundcloud_url: (row.soundcloud_url as string | null) ?? undefined,
  };
}

function mapRow(row: Record<string, unknown>): ChunkResult {
  return {
    content: row.content as string,
    source: row.source as string,
    title: row.title as string,
    speaker: (row.speaker as string | null) ?? undefined,
    date: (row.date as string | null) ?? undefined,
    url: (row.url as string | null) ?? undefined,
    soundcloud_url: (row.soundcloud_url as string | null) ?? undefined,
    page: (row.page as number | null) ?? undefined,
    chunk_index: (row.chunk_index as number | null) ?? undefined,
    similarity: row.similarity as number,
  };
}

/**
 * Factory for retrieval operations bound to a caller-supplied Supabase client.
 * Never imports `src/lib/supabase.ts` so least-privilege callers (like the MCP
 * server) can run without `SUPABASE_SECRET_KEY`.
 */
export function createRetrieval(
  supabase: SupabaseClient,
  deps?: RetrievalDeps
): RetrievalClient {
  const embed = deps?.getEmbedding ?? defaultGetEmbedding;

  async function embedWithSignal(
    text: string,
    signal?: AbortSignal
  ): Promise<number[]> {
    try {
      return await embed(text, signal ? { abortSignal: signal } : undefined);
    } catch (err) {
      if (signal?.aborted || isTimeoutError(err)) {
        throw new RetrievalTimeoutError("Embedding request timed out", err);
      }
      throw err;
    }
  }

  async function searchByContentVector(
    embedding: number[],
    limit: number,
    throwOnError?: boolean,
    signal?: AbortSignal
  ): Promise<ChunkResult[]> {
    let rpcCall = supabase.rpc("match_chunks", {
      query_embedding: embedding,
      match_count: limit,
      match_threshold: 0.15,
    });
    if (signal) {
      rpcCall = rpcCall.abortSignal(signal);
    }

    const { data, error } = await rpcCall;

    if (error) {
      if (throwOnError) {
        throw wrapSupabaseError("Supabase retrieval error", error, signal);
      }
      console.error("Supabase retrieval error:", error);
      return [];
    }

    return (data ?? []).map(mapRow);
  }

  async function searchByContent(
    query: string,
    options?: SearchByContentOptions
  ): Promise<ChunkResult[]> {
    const limit = options?.limit ?? 15;
    const signal = createTimeoutSignal(options?.timeoutMs);
    const embedding =
      options?.embedding ?? (await embedWithSignal(query, signal));

    let rpcCall = supabase.rpc("match_chunks_hybrid", {
      query_embedding: embedding,
      query_text: query,
      match_count: limit,
      per_document: 3,
    });
    if (signal) {
      rpcCall = rpcCall.abortSignal(signal);
    }

    const { data, error } = await rpcCall;

    if (!error) return (data ?? []).map(mapRow);

    if (options?.throwOnError) {
      throw wrapSupabaseError("Supabase hybrid retrieval error", error, signal);
    }

    if (isMissingFunction(error)) {
      console.warn(
        "match_chunks_hybrid not found — apply supabase/schema.sql. " +
          "Falling back to plain vector search."
      );
      return searchByContentVector(embedding, limit, false, signal);
    }

    console.error("Supabase hybrid retrieval error:", error);
    return [];
  }

  async function fetchDocumentPageByExactTitle(
    title: string,
    limit: number,
    offset: number,
    throwOnError?: boolean,
    signal?: AbortSignal
  ): Promise<{
    document: DocumentMetadata;
    chunks: ChunkResult[];
    totalChunks: number;
  } | null> {
    let docQuery = supabase
      .from("documents")
      .select("id, source, title, speaker, date, url, soundcloud_url")
      .eq("title", title)
      .limit(1);
    if (signal) {
      docQuery = docQuery.abortSignal(signal);
    }
    const { data: doc, error: docError } = await docQuery.maybeSingle();

    if (docError) {
      if (throwOnError) {
        throw wrapSupabaseError("Supabase documents lookup error", docError, signal);
      }
      console.error("documents lookup error:", docError);
      return null;
    }

    if (!doc) return null;

    const document = mapDocRow(doc as Record<string, unknown>);

    let chunkQuery = supabase
      .from("chunks")
      .select("content, page, chunk_index", { count: "exact" })
      .eq("document_id", doc.id)
      .order("page", { nullsFirst: true })
      .order("chunk_index", { ascending: true })
      .range(offset, offset + limit - 1);
    if (signal) {
      chunkQuery = chunkQuery.abortSignal(signal);
    }
    const { data, count, error } = await chunkQuery;

    if (error) {
      if (isRangeNotSatisfiable(error)) {
        let countQuery = supabase
          .from("chunks")
          .select("id", { count: "exact", head: true })
          .eq("document_id", doc.id);
        if (signal) {
          countQuery = countQuery.abortSignal(signal);
        }
        const { count: exactCount, error: countError } = await countQuery;
        if (countError) {
          if (throwOnError) {
            throw wrapSupabaseError(
              "Supabase chunks count error",
              countError,
              signal
            );
          }
          console.error("chunks count error:", countError);
          return null;
        }
        return {
          document,
          chunks: [],
          totalChunks: exactCount ?? 0,
        };
      }

      if (throwOnError) {
        throw wrapSupabaseError("Supabase chunks lookup error", error, signal);
      }
      console.error("chunks by document_id error:", error);
      return null;
    }

    const chunks = (data ?? []).map((c: Record<string, unknown>) => ({
      content: c.content as string,
      source: document.source,
      title: document.title,
      speaker: document.speaker,
      date: document.date,
      url: document.url,
      soundcloud_url: document.soundcloud_url,
      page: (c.page as number | null) ?? undefined,
      chunk_index: (c.chunk_index as number | null) ?? undefined,
      similarity: 1.0,
    }));

    return {
      document,
      chunks,
      totalChunks: count ?? chunks.length,
    };
  }

  async function fetchDocumentsByTitles(
    titles: string[],
    throwOnError?: boolean,
    signal?: AbortSignal
  ): Promise<DocumentMetadata[]> {
    if (titles.length === 0) return [];
    let query = supabase
      .from("documents")
      .select("source, title, speaker, date, url, soundcloud_url")
      .in("title", titles);
    if (signal) {
      query = query.abortSignal(signal);
    }
    const { data, error } = await query;

    if (error) {
      if (throwOnError) {
        throw wrapSupabaseError("Supabase documents lookup error", error, signal);
      }
      console.error("documents lookup error:", error);
      return [];
    }

    const byTitle = new Map<string, DocumentMetadata>();
    for (const row of data ?? []) {
      const meta = mapDocRow(row as Record<string, unknown>);
      byTitle.set(meta.title, meta);
    }

    return titles
      .map((t) => byTitle.get(t))
      .filter((d): d is DocumentMetadata => d !== undefined);
  }

  async function searchByTitle(
    ref: string,
    options?: SearchByTitleOptions
  ): Promise<ChunkResult[]> {
    const limit = options?.limit ?? 40;
    const offset = options?.offset ?? 0;
    const signal = createTimeoutSignal(options?.timeoutMs);

    const canonical = resolveDocumentTitle(ref);
    if (canonical) {
      const exact = await fetchDocumentPageByExactTitle(
        canonical,
        limit,
        offset,
        options?.throwOnError,
        signal
      );
      if (exact && exact.chunks.length > 0) return exact.chunks;
    }

    let rpcCall = supabase.rpc("chunks_by_title", {
      filter_title: ref,
      max_chunks: limit,
    });
    if (signal) {
      rpcCall = rpcCall.abortSignal(signal);
    }
    const { data, error } = await rpcCall;

    if (error) {
      if (options?.throwOnError) {
        throw wrapSupabaseError("Supabase chunks_by_title error", error, signal);
      }
      console.error("chunks_by_title error:", error);
      return [];
    }

    return (data ?? []).map((row: Record<string, unknown>) => ({
      ...mapRow(row),
      similarity: 1.0,
    }));
  }

  async function findDocument(
    ref: string,
    options?: SearchByTitleOptions
  ): Promise<DocumentLookupResult> {
    const limit = options?.limit ?? 8;
    const offset = options?.offset ?? 0;
    const throwOnError = options?.throwOnError;
    const signal = createTimeoutSignal(options?.timeoutMs);

    const resolution = resolveDocumentReference(ref);

    if (resolution.status === "resolved") {
      const page = await fetchDocumentPageByExactTitle(
        resolution.title,
        limit,
        offset,
        throwOnError,
        signal
      );
      if (page) {
        return {
          status: "found",
          document: page.document,
          chunks: page.chunks,
          totalChunks: page.totalChunks,
          offset,
          limit,
          hasMore:
            page.chunks.length > 0 &&
            offset + page.chunks.length < page.totalChunks,
        };
      }
    }

    if (resolution.status === "ambiguous") {
      const candidates = await fetchDocumentsByTitles(
        resolution.candidates,
        throwOnError,
        signal
      );
      if (candidates.length > 0) {
        return { status: "ambiguous", candidates };
      }
    }

    // Fallback: escaped ILIKE lookup on documents.title so unaliased partial
    // titles still either resolve cleanly (1 match) or surface candidates (>1).
    const trimmed = ref.trim();
    if (trimmed.length >= 3) {
      const pattern = `%${escapeIlikePattern(trimmed)}%`;
      let ilikeQuery = supabase
        .from("documents")
        .select("source, title, speaker, date, url, soundcloud_url")
        .ilike("title", pattern)
        .order("title", { ascending: true })
        .limit(10);
      if (signal) {
        ilikeQuery = ilikeQuery.abortSignal(signal);
      }
      const { data, error } = await ilikeQuery;

      if (error) {
        if (throwOnError) {
          throw wrapSupabaseError("Supabase documents search error", error, signal);
        }
        console.error("documents search error:", error);
        return { status: "not_found", candidates: [] };
      }

      const matches = (data ?? []).map((row) =>
        mapDocRow(row as Record<string, unknown>)
      );
      if (matches.length === 1) {
        const page = await fetchDocumentPageByExactTitle(
          matches[0].title,
          limit,
          offset,
          throwOnError,
          signal
        );
        if (page) {
          return {
            status: "found",
            document: page.document,
            chunks: page.chunks,
            totalChunks: page.totalChunks,
            offset,
            limit,
            hasMore:
              page.chunks.length > 0 &&
              offset + page.chunks.length < page.totalChunks,
          };
        }
      }
      if (matches.length > 1) {
        return { status: "ambiguous", candidates: matches };
      }
    }

    return { status: "not_found", candidates: [] };
  }

  async function searchWithinDocument(
    query: string,
    title: string,
    options?: SearchWithinDocumentOptions
  ): Promise<ChunkResult[]> {
    const limit = options?.limit ?? 10;
    const signal = createTimeoutSignal(options?.timeoutMs);

    let filterTitle: string;
    if (options?.exactOnly) {
      let docQuery = supabase
        .from("documents")
        .select("title")
        .eq("title", title)
        .limit(1);
      if (signal) {
        docQuery = docQuery.abortSignal(signal);
      }
      const { data: doc, error: docError } = await docQuery.maybeSingle();

      if (docError) {
        if (options.throwOnError) {
          throw wrapSupabaseError(
            "Supabase documents lookup error",
            docError,
            signal
          );
        }
        console.error("documents lookup error:", docError);
        return [];
      }

      if (!doc) {
        throw new DocumentNotFoundError(title);
      }

      filterTitle = doc.title as string;
    } else {
      // Resolve loose references to the canonical title so the ILIKE filter lands
      // on the right document (falls back to the raw reference if unresolved).
      filterTitle = resolveDocumentTitle(title) ?? title;
    }

    const embedding = await embedWithSignal(query, signal);

    let rpcCall = supabase.rpc("match_chunks_filtered", {
      query_embedding: embedding,
      filter_title: filterTitle,
      match_count: limit,
      match_threshold: 0.1,
    });
    if (signal) {
      rpcCall = rpcCall.abortSignal(signal);
    }

    const { data, error } = await rpcCall;

    if (error) {
      if (options?.throwOnError) {
        throw wrapSupabaseError(
          "Supabase filtered retrieval error",
          error,
          signal
        );
      }
      console.error("Filtered retrieval error:", error);
      return [];
    }

    return (data ?? []).map(mapRow);
  }

  async function verifyReadAccess(): Promise<
    { ok: true; sampleTitle: string } | { ok: false; reason: string }
  > {
    const { data, error } = await supabase
      .from("documents")
      .select("id, title")
      .limit(1);

    if (error) {
      return {
        ok: false,
        reason: `Database read check failed (${error.code || "no-code"}): ${error.message}`,
      };
    }

    if (!data || data.length === 0) {
      return {
        ok: false,
        reason:
          "Database read check returned 0 rows from documents. Verify MCP_SUPABASE_JWT has role='mcp_readonly' and the mcp_readonly RLS policies are applied.",
      };
    }

    return { ok: true, sampleTitle: String(data[0].title ?? "") };
  }

  return {
    searchByContent,
    searchByTitle,
    findDocument,
    searchWithinDocument,
    verifyReadAccess,
  };
}
