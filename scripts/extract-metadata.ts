import { METADATA_OVERRIDES } from "./metadata-overrides";

export const CANONICAL_KINLEY_NAME = "Dr. Henry Clifford Kinley";

export interface ExtractedMetadata {
  speaker: string | null;
  date: string | null;
}

const MONTHS: Record<string, string> = {
  jan: "January",
  january: "January",
  feb: "February",
  february: "February",
  mar: "March",
  march: "March",
  apr: "April",
  april: "April",
  may: "May",
  jun: "June",
  june: "June",
  jul: "July",
  july: "July",
  aug: "August",
  august: "August",
  sep: "September",
  sept: "September",
  september: "September",
  oct: "October",
  october: "October",
  nov: "November",
  november: "November",
  dec: "December",
  december: "December",
};

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

const MONTH_PATTERN =
  String.raw`(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:t(?:ember)?)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)\.?`;

const WEEKDAY_PATTERN =
  String.raw`(?:Sunday|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday)`;

// Errata notice prepended before the real title page on "Church is the Body of Yahshua".
const COMPLETE_SESSION_MARKER =
  "THE FOLLOWING IS THE TRANSCRIPT OF THE COMPLETE CLASS SESSION:";

// Boundaries where the title/speaker/date header ends and credits, attendance,
// transcriber notes, or body dialogue begin. Stopping here prevents grabbing
// recorder names ("recorded by Dr. Carl F. Gross"), approval dates
// ("DATE: 10-12-1993"), or body prose ("Now Dr. Mathess").
const HEADER_STOP_RE = new RegExp(
  [
    String.raw`\brecorded\s+by\b`,
    String.raw`\boriginally\s+recorded\b`,
    String.raw`\brecorder\s+by\b`,
    String.raw`\brecorder\s+unknown\b`,
    String.raw`\baudio\s+(?:cassette|tape)\s+recording\b`,
    String.raw`\breel\s+recording\b`,
    String.raw`\breceived\s+(?:from|by)\b`,
    String.raw`\btranscribed\s+by\b`,
    String.raw`\btranscriber(?:'|’)?s?\b`,
    String.raw`\btyped\s+by\b`,
    String.raw`\btype:\s*start\b`,
    String.raw`\bproofread`,
    String.raw`\bapproved\s+by\b`,
    String.raw`\bprinted\s+by\b`,
    String.raw`\b(?:1|2|3|one|two)\s+\d+\s+minute\b`,
    String.raw`\bpresent\s+at\s+the\s+meeting\b`,
    String.raw`\bpresent\s+on\s+tape\b`,
    String.raw`\bdr\.?\s*kinley\s*:`,
  ].join("|"),
  "i"
);

function normalizeMonth(raw: string): string {
  return MONTHS[raw.toLowerCase().replace(/\.$/, "")] ?? raw;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/[\u00a0\s]+/g, " ").trim();
}

function expandTwoDigitYear(yy: string): string {
  const n = Number(yy);
  return String(n >= 50 ? 1900 + n : 2000 + n);
}

/**
 * Extract the pre-credit lecture header block from raw transcript content.
 */
export function extractHeaderRegion(content: string): string {
  const norm = normalizeWhitespace(content);
  const markerIdx = norm.indexOf(COMPLETE_SESSION_MARKER);
  const start =
    markerIdx !== -1 ? markerIdx + COMPLETE_SESSION_MARKER.length : 0;
  const slice = norm.slice(start, start + 700).trim();
  const stop = slice.match(HEADER_STOP_RE);
  if (stop && stop.index !== undefined && stop.index > 10) {
    return slice.slice(0, stop.index).trim();
  }
  return slice.slice(0, 320).trim();
}

/**
 * Parse an explicit solo speaker credit from the pre-credit header.
 * Never infers speakers from recorders, attendees, locations, or body turns.
 */
export function parseHeaderSpeaker(header: string): string | null {
  // Explicit "by ..." attribution (tolerates missing "Dr." and "Dr.Henry")
  if (
    /\bby\s+(?:dr\.?\s*)?(?:henry\s+(?:clifford|c\.?)|h\.?\s*c\.?)\s*kinley\b/i.test(
      header
    )
  ) {
    return CANONICAL_KINLEY_NAME;
  }

  // Explicit "SPEAKER: DR. H. C. KINLEY" label (e.g. 1958 Video)
  if (/\bSPEAKER\s*:\s*DR\.?\s*H\.?\s*C\.?\s*KINLEY\b/i.test(header)) {
    return CANONICAL_KINLEY_NAME;
  }

  // Bare header credit (no "by "), e.g. "7) 1966: HELL: WHAT AND WHERE Dr. Henry C. Kinley Los Angeles..."
  // Exclude LOCATION / DISPUTANTS / multi-speaker headers.
  if (
    !/\b(?:LOCATION|DISPUTANTS)\s*:/i.test(header) &&
    /\bDr\.?\s+Henry\s+(?:Clifford|C\.?)\s+Kinley\b/i.test(header)
  ) {
    return CANONICAL_KINLEY_NAME;
  }

  return null;
}

/**
 * Parse an explicit lecture date from the leading heading in the header block.
 * Returns null if the heading has no explicit date or contains conflicting
 * full dates (requiring an explicit reviewed override).
 */
export function parseHeaderDate(header: string): string | null {
  // Strip leading item number and optional asterisk, e.g. "25) * "
  const lead = header.replace(/^\d+\)\s*\*?\s*/, "");

  // Check for conflicting full dates in the immediate heading + subtitle
  // (before prose notes like "The 1969 IDMR Convention was from..." or
  // "The following evening, July 24, 1971...").
  const immediateHeader = header.split(
    /\b(?:The\s+\d{4}\s+IDMR\s+Convention|The\s+first\s+time\s+Dr\.\s+Kinley|Burbank\s+Mitchell\s+speaks|CATALOG\b|Catalog\b)/i
  )[0];
  const fullDatesInLead = [
    ...immediateHeader.matchAll(
      new RegExp(String.raw`\b(${MONTH_PATTERN})\s+(\d{1,2})\s*,\s*(\d{4})\b`, "gi")
    ),
  ].map((m) => `${normalizeMonth(m[1])} ${Number(m[2])}, ${m[3]}`);
  if (new Set(fullDatesInLead).size > 1) {
    return null;
  }

  // 1. Two-day event: "DECEMBER 9, 10, 1963"
  const twoDay = lead.match(
    new RegExp(
      String.raw`^(?:\d{4}\s+CONVENTION:\s*)?(${MONTH_PATTERN})\s+(\d{1,2})\s*,\s*(\d{1,2})\s*,\s*(\d{4})\b`,
      "i"
    )
  );
  if (twoDay) {
    return `${normalizeMonth(twoDay[1])} ${Number(twoDay[2])}-${Number(twoDay[3])}, ${twoDay[4]}`;
  }

  // 2. Uncertain day: "MAY 5 or 12,1968"
  const orDay = lead.match(
    new RegExp(
      String.raw`^(${MONTH_PATTERN})\s+(\d{1,2})\s+or\s+(\d{1,2})\s*,\s*(\d{4})\b`,
      "i"
    )
  );
  if (orDay) {
    return `${normalizeMonth(orDay[1])} ${Number(orDay[2])} or ${Number(orDay[3])}, ${orDay[4]}`;
  }

  // 3. Full single date: "APRIL 13, 1975", "SUNDAY, DECEMBER 21, 1975", "1967 CONVENTION: JULY 18,1967"
  const fullDate = lead.match(
    new RegExp(
      String.raw`^(?:${WEEKDAY_PATTERN},?\s*)?(?:\d{4}\s+CONVENTION:\s*)?(${MONTH_PATTERN})\s+(\d{1,2})\s*,\s*(\d{4})\b`,
      "i"
    )
  );
  if (fullDate) {
    return `${normalizeMonth(fullDate[1])} ${Number(fullDate[2])}, ${fullDate[3]}`;
  }

  // 4. Month + Year: "MAY, 1966", "JUNE 1967", "SUNDAY NIGHT IN JUNE, 1971"
  const monthYear = lead.match(
    new RegExp(
      String.raw`^(?:${WEEKDAY_PATTERN}\s+(?:MORNING|NIGHT|AFTERNOON)\s+IN\s+)?(${MONTH_PATTERN})\s*,?\s*(\d{4})\b`,
      "i"
    )
  );
  if (monthYear) {
    return `${normalizeMonth(monthYear[1])} ${monthYear[2]}`;
  }

  // 5. Numeric M/YY heading: "6/67:" -> "June 1967"
  const slashMonthYear = lead.match(/^(\d{1,2})\/(\d{2})\s*:/);
  if (slashMonthYear) {
    const monthIdx = Number(slashMonthYear[1]) - 1;
    if (monthIdx >= 0 && monthIdx < 12) {
      return `${MONTH_NAMES[monthIdx]} ${expandTwoDigitYear(slashMonthYear[2])}`;
    }
  }

  // 6. Approximate / range dates
  const lateEarly = lead.match(/^LATE\s+(\d{4})\s*,\s*EARLY\s+(\d{4})\b/i);
  if (lateEarly) {
    return `Late ${lateEarly[1]} or early ${lateEarly[2]}`;
  }

  const slashYearRange = lead.match(
    new RegExp(
      String.raw`^(?:A\s+${WEEKDAY_PATTERN}\s+(?:MORNING|NIGHT|AFTERNOON)\s+IN\s+)?(\d{4})\s*\/\s*(\d{4})\b`,
      "i"
    )
  );
  if (slashYearRange) {
    return `${slashYearRange[1]} or ${slashYearRange[2]}`;
  }

  const dashYearRange = lead.match(/^(\d{4})\s*[–-]\s*(\d{4})\b/);
  if (dashYearRange) {
    return `${dashYearRange[1]}\u2013${dashYearRange[2]}`;
  }

  const earlyDecade = lead.match(/^EARLY\s+(\d{2})[’']S\b/i);
  if (earlyDecade) {
    return `Early ${expandTwoDigitYear(earlyDecade[1])}s`;
  }

  const earlyYear = lead.match(/^EARLY\s+(\d{2,4})\b/i);
  if (earlyYear) {
    const year =
      earlyYear[1].length === 2
        ? expandTwoDigitYear(earlyYear[1])
        : earlyYear[1];
    return `Early ${year}`;
  }

  const seasonYear = lead.match(
    /^(SPRING|SUMMER|FALL|AUTUMN|WINTER)\s*,?\s*(\d{4})\b/i
  );
  if (seasonYear) {
    const season =
      seasonYear[1][0].toUpperCase() + seasonYear[1].slice(1).toLowerCase();
    return `${season} ${seasonYear[2]}`;
  }

  // 7. Year only: "1966:", "1958 VIDEO", "1965:SPECIAL..."
  const yearOnly = lead.match(/^(\d{4})(?:\s*[:*]|\s+VIDEO\b)/i);
  if (yearOnly) {
    return yearOnly[1];
  }

  return null;
}

/**
 * Derive canonical speaker and date metadata from a transcript's canonical
 * title and raw content, applying reviewed overrides where the header alone
 * is ambiguous or missing a credit.
 */
export function extractTranscriptMetadata(
  title: string,
  content: string
): ExtractedMetadata {
  const header = extractHeaderRegion(content);
  let speaker = parseHeaderSpeaker(header);
  let date = parseHeaderDate(header);

  const override = METADATA_OVERRIDES.get(title);
  if (override) {
    if (override.speaker !== undefined) speaker = override.speaker;
    if (override.date !== undefined) date = override.date;
  }

  return { speaker, date };
}
