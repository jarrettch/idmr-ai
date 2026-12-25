export type TextbookVolume = "I" | "II" | "III" | "IV";

export interface TextbookAttribution {
  volume: TextbookVolume | null;
  author: string | null;
}

export const TEXTBOOK_PRIMARY_AUTHOR = "Dr. Henry Clifford Kinley";
export const TEXTBOOK_VOLUME_III_AUTHOR = "Dr. Robert Harris";

/**
 * Map a textbook PDF page number to its volume and author, verified against
 * the volume title pages in `data/pdf_raw/textbook.json`:
 *   - Pages < 23: front matter (no volume)
 *   - Volume I:   23-152 (Dr. Henry Clifford Kinley)
 *   - Volume II:  153-206 (Dr. Henry Clifford Kinley)
 *   - Volume III: 207-335 (Dr. Robert Harris)
 *   - Volume IV:  336+    (Dr. Henry Clifford Kinley)
 *
 * Returns `{ volume: null, author: null }` for transcripts, missing or invalid
 * page numbers, and front matter.
 */
export function getTextbookAttribution(
  source: string,
  page?: number | null
): TextbookAttribution {
  if (
    source !== "textbook" ||
    typeof page !== "number" ||
    !Number.isInteger(page) ||
    page < 23
  ) {
    return { volume: null, author: null };
  }
  if (page <= 152) {
    return { volume: "I", author: TEXTBOOK_PRIMARY_AUTHOR };
  }
  if (page <= 206) {
    return { volume: "II", author: TEXTBOOK_PRIMARY_AUTHOR };
  }
  if (page <= 335) {
    return { volume: "III", author: TEXTBOOK_VOLUME_III_AUTHOR };
  }
  return { volume: "IV", author: TEXTBOOK_PRIMARY_AUTHOR };
}
