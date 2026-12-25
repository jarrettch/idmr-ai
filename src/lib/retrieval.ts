import { supabase } from "./supabase";
import { createRetrieval } from "./retrieval-core";

export {
  createRetrieval,
  DocumentNotFoundError,
  type ChunkResult,
  type DocumentLookupResult,
  type DocumentMetadata,
  type RetrievalClient,
  type RetrievalDeps,
  type SearchByContentOptions,
  type SearchByTitleOptions,
  type SearchWithinDocumentOptions,
} from "./retrieval-core";

const defaultRetrieval = createRetrieval(supabase);

/**
 * General content search across all chunks. Hybrid: fuses vector similarity,
 * full-text relevance, and document-title similarity, then caps how many
 * chunks any one document may contribute. See `match_chunks_hybrid` in
 * `supabase/schema.sql` for the fusion itself and the benchmark that motivated
 * it (`specs/SEARCH-BENCHMARK-2026-07-29.md`).
 *
 * Falls back to plain vector search when the hybrid RPC is missing, so
 * deploying this code before applying the schema degrades rather than breaks.
 */
export const searchByContent = defaultRetrieval.searchByContent;

/**
 * Fetch chunks from a specific document (sequential order). Resolves loose
 * references — content headings ("Sunday Morning 74/75"), "also called" names
 * ("the Christmas tape"), dates, disputants — to the canonical document via a
 * fuzzy title/alias match. Falls back to the fuzzy ILIKE RPC on the raw
 * reference when nothing resolves confidently.
 */
export const searchByTitle = defaultRetrieval.searchByTitle;

/**
 * Vector search filtered to a specific document title.
 */
export const searchWithinDocument = defaultRetrieval.searchWithinDocument;
