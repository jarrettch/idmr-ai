// Reviewed metadata overrides for transcripts whose canonical speaker or date
// cannot be derived unambiguously from the raw header text alone.
// Keyed by exact canonical `documents.title` (lecture_id).

export interface MetadataOverride {
  speaker?: string | null;
  date?: string | null;
  reason: string;
}

export const METADATA_OVERRIDES: ReadonlyMap<string, MetadataOverride> =
  new Map([
    [
      "1958 Ministers Meeting Before First Class in Los Angeles (December 6, 1958)",
      {
        date: "December 6, 1958",
        reason:
          "Header/title state DECEMBER 6, 1958 while subtitle states December 7, 1958; owner selected December 6, 1958.",
      },
    ],
    [
      "1st National Convention: Business Meeting (July 15, 1967)",
      {
        speaker: "Multiple speakers",
        reason:
          "Multi-speaker convention business meeting (chaired by Dr. Carl F. Gross with Dr. Kinley and state reports); no solo speaker credit.",
      },
    ],
    [
      "Adamic Transgression Corrected to Edenic Transgression",
      {
        speaker: "Dr. Henry Clifford Kinley and others",
        reason:
          "Multi-speaker apartment meeting (Present at the meeting: Dr. Kinley, Dr. Gross, Dr. Harris, Dennis Droulard, Gary Mathess, Alfonso Maclin).",
      },
    ],
    [
      "Carnal Mind Defined",
      {
        speaker: "Dr. Henry Clifford Kinley and others",
        reason:
          "Multi-speaker apartment discussion (PRESENT ON TAPE: Dr. Henry C. Kinley, Dr. Sandra Giragosian, Dr. Lawrence Palmieri, Dr. David Rosen, and others).",
      },
    ],
    [
      "Debate with the Church of Christ",
      {
        speaker: "Dr. Henry Clifford Kinley and R.N. Hogan",
        reason:
          "Header lists DISPUTANTS: RN HOGAN AND DR. HENRY C. KINLEY; owner-approved canonical ordering and formatting.",
      },
    ],
    [
      "Gospel of the Kingdom (Righteousness, Peace and Joy in the Holy Spirit) in You Now",
      {
        speaker: "Dr. Henry Clifford Kinley",
        reason:
          "Header omits a speaker credit; owner-confirmed from transcript body (Dr. Kinley: for 217 turns).",
      },
    ],
    [
      "Love and Lust",
      {
        speaker: "Dr. Henry Clifford Kinley",
        reason:
          "Header omits a speaker credit; owner-confirmed from transcript body (Dr. Kinley : for 65 turns).",
      },
    ],
    [
      "Spiritual Covenant by Faith",
      {
        date: "1966",
        reason:
          "Header contains a space typo ('* 19 66:'), confirmed by Catalog#: 66 CF.",
      },
    ],
  ]);
