import { stripBoilerplate } from "./strip-boilerplate";
import {
  extractCatalogValues,
  findCatalogCredits,
} from "./catalog-grammar";
import { buildTranscriptAliasEntry } from "./build-aliases";
import { chunkTranscript } from "./chunk";
import { shouldIncludeDocument } from "./document-policy";
import {
  extractHeaderRegion,
  extractTranscriptMetadata,
  parseHeaderDate,
  parseHeaderSpeaker,
} from "./extract-metadata";
import {
  parseUpdateArgs,
  planMetadataRollback,
  planMetadataUpdates,
  renderRollbackSql,
} from "./update-metadata";
import { planTailTrims, planFullSnapshot } from "./reconcile";
import { resolveDocumentTitle } from "../src/lib/resolve-document";
import {
  DEFAULT_RATE_LIMITS,
  clientAddress,
  clientKey,
  parseLimit,
  rateLimitMessage,
  rateLimitResponse,
  rateLimits,
} from "../src/lib/rate-limit";
import { getTextbookAttribution } from "../src/lib/textbook";

interface Check {
  name: string;
  run: () => boolean;
  detail: string;
}

const stripCases: Array<{
  name: string;
  input: string;
  removed: string[];
  preserved: string[];
}> = [
  {
    name: "speaker-ended convention",
    input:
      "TRANSCRIBER'S NOTES 1. … indicates that the speaker ended a word or a sentence without verbally completing it. Dr. Kinley: Body begins.",
    removed: ["the speaker ended a word"],
    preserved: ["Dr. Kinley: Body begins."],
  },
  {
    name: "group-comments convention",
    input:
      "TRANSCRIBER'S NOTES 1. Group comments and general conversation has not been transcribed unless it was pertinent to Dr. Kinley's discourse. Dr. Kinley: Body begins.",
    removed: ["Group comments and general conversation"],
    preserved: ["Dr. Kinley: Body begins."],
  },
  {
    name: "audience-response convention block",
    input:
      "TRANSCRIBER'S NOTES 1. words such as ah, see, you see, were left out for the comprehensibility for the reader. 2. ( CAPITALS LETTERS) explains noises in the background 3. … means that the word or sentence was not completed 4. Audience responses are only included if more than one person responded Dr. Kinley: Body begins.",
    removed: [
      "words such as ah",
      "CAPITALS LETTERS",
      "word or sentence was not completed",
      "Audience responses are only included",
    ],
    preserved: ["Dr. Kinley: Body begins."],
  },
  {
    name: "en-dash catalog separator",
    input: "CATALOG # – 71.0213 Dr. Kinley: Body begins.",
    removed: ["CATALOG"],
    preserved: ["Dr. Kinley: Body begins."],
  },
  {
    name: "catalog stops before header field",
    input: "CATALOG NUMBER: 73.1225 DATE: Christmas Day Dr. Kinley: Body begins.",
    removed: ["CATALOG", "73.1225"],
    preserved: ["DATE: Christmas Day", "Dr. Kinley: Body begins."],
  },
  {
    name: "mid-body catalog prose and cassette marker",
    input:
      `${"Preamble context. ".repeat(180)}Dr. Kinley: a catalog of the sins was described. ` +
      "(END OF THE ORIGINAL 1ST 120 MINUTE AUDIO CASSETTE SIDE 2) Body continues.",
    removed: [],
    preserved: [
      "a catalog of the sins",
      "(END OF THE ORIGINAL 1ST 120 MINUTE AUDIO CASSETTE SIDE 2)",
      "Body continues.",
    ],
  },
  {
    name: "artificial preamble boundary does not terminate a match",
    input:
      `${"x".repeat(2410)} Audience comments are retained in this sermon discussion ` +
      `${"without a structural terminator ".repeat(20)}BODY_SENTINEL`,
    removed: [],
    preserved: ["Audience comments are retained", "BODY_SENTINEL"],
  },
];

const checks: Check[] = [];

for (const testCase of stripCases) {
  const { cleaned } = stripBoilerplate(testCase.input);
  for (const text of testCase.removed) {
    checks.push({
      name: `${testCase.name}: removes ${JSON.stringify(text)}`,
      run: () => !cleaned.includes(text),
      detail: `cleaned=${JSON.stringify(cleaned.slice(0, 500))}`,
    });
  }
  for (const text of testCase.preserved) {
    checks.push({
      name: `${testCase.name}: preserves ${JSON.stringify(text)}`,
      run: () => cleaned.includes(text),
      detail: `cleaned=${JSON.stringify(cleaned.slice(-700))}`,
    });
  }
}

const aliasCases: Array<[string, string]> = [
  ["67CB", "Come Out of Babylon"],
  ["73 SS", "Satanic Spirits in Ministers"],
  ["31A", "Ignorance and Blasphemy"],
  ["71.0213", "Discussion at San Luis Obispo"],
  ["67.0717 P", "Paul and the Eunuchs"],
];

for (const [ref, title] of aliasCases) {
  const actual = resolveDocumentTitle(ref);
  checks.push({
    name: `catalog alias ${JSON.stringify(ref)}`,
    run: () => actual === title,
    detail: `actual=${JSON.stringify(actual)} expected=${JSON.stringify(title)}`,
  });
}

const catalogFixture =
  "GREER CATALOG #: 36B ROTHSTEIN CATALOG #: 73 SS " +
  "CATALOG # – 71.0213 CATALOG #: 65? SSB " +
  "CATALOG NUMBER: 73.1225 DATE: Christmas Day";
const catalogValues = extractCatalogValues(catalogFixture);
for (const expected of ["36B", "73 SS", "71.0213", "65? SSB", "73.1225"]) {
  checks.push({
    name: `catalog parser extracts ${JSON.stringify(expected)}`,
    run: () => catalogValues.includes(expected),
    detail: `values=${JSON.stringify(catalogValues)}`,
  });
}
checks.push({
  name: "catalog parser does not consume DATE header",
  run: () =>
    findCatalogCredits(catalogFixture).every(
      (credit) => !catalogFixture.slice(credit.start, credit.end).includes("DATE")
    ),
  detail: JSON.stringify(findCatalogCredits(catalogFixture)),
});

const hardWrapValues = extractCatalogValues(
  "Catalog #: 67CB T ranscribed by Shannon Brewster"
);
checks.push({
  name: "catalog parser rejects a hard-wrapped header initial as a suffix",
  run: () => hardWrapValues.length === 1 && hardWrapValues[0] === "67CB",
  detail: `values=${JSON.stringify(hardWrapValues)}`,
});

const ocrValues = extractCatalogValues(
  "Catalog #: 67.O7l7 P transcribed by Gerry Rothstein"
);
checks.push({
  name: "catalog parser emits reviewed OCR correction and raw fallback",
  run: () =>
    ocrValues[0] === "67.0717 P" && ocrValues.includes("67.O7l7 P"),
  detail: `values=${JSON.stringify(ocrValues)}`,
});

const generatedFixture = buildTranscriptAliasEntry({
  title: "Fixture Transcript",
  content:
    "A FIXTURE HEADING Catalog #: 11A GREER CATALOG #: 22 BB " +
    "ROTHSTEIN CATALOG #: 33C transcribed by Example",
});
checks.push({
  name: "alias generator keeps every catalog credit",
  run: () =>
    generatedFixture !== null &&
    ["11A", "22 BB", "33C"].every((value) =>
      generatedFixture.aliases.includes(value)
    ),
  detail: `entry=${JSON.stringify(generatedFixture)}`,
});

const excludedTranscript = {
  title: "Transcripts",
  speaker: "",
  date: null,
  url: "https://example.test/transcripts",
  content: "A scraped transcript index, not a lecture.",
};
checks.push({
  name: "shared policy excludes the junk transcript index",
  run: () =>
    !shouldIncludeDocument({
      source: "transcript",
      title: excludedTranscript.title,
    }),
  detail: "Transcripts must be excluded at every generated-data consumer",
});
checks.push({
  name: "chunk generator applies the shared document policy",
  run: () => chunkTranscript(excludedTranscript).length === 0,
  detail: "The excluded transcript index must never enter chunks.jsonl",
});
checks.push({
  name: "alias generator applies the shared document policy",
  run: () => buildTranscriptAliasEntry(excludedTranscript) === null,
  detail: "The excluded transcript index must never enter document-aliases.ts",
});

// --- embed.ts stale-chunk reconciliation (mocked file/DB state) ---
// Mock scenario: doc 1 is paged (textbook-like) and re-chunked with page 2
// dropped and page 1 shrunk from 3 chunks to 2; doc 2 is unpaged and
// unchanged; doc 3 exists only in the DB (absent from the file).
const mockFile = [
  { docId: 1, page: 1, chunkIndex: 0 },
  { docId: 1, page: 1, chunkIndex: 1 },
  { docId: 2, page: null, chunkIndex: 0 },
];
const mockDbChunks = [
  { id: 10, docId: 1, page: 1, chunkIndex: 0 },
  { id: 11, docId: 1, page: 1, chunkIndex: 1 },
  { id: 12, docId: 1, page: 1, chunkIndex: 2 }, // shrunken tail
  { id: 13, docId: 1, page: 2, chunkIndex: 0 }, // dropped page
  { id: 14, docId: 2, page: null, chunkIndex: 0 },
  { id: 15, docId: 3, page: null, chunkIndex: 0 }, // absent doc's chunk
];
const mockDbDocs = [
  { id: 1, source: "textbook", title: "Paged Doc" },
  { id: 2, source: "transcript", title: "Unpaged Doc" },
  { id: 3, source: "transcript", title: "Removed Doc" },
];

const trims = planTailTrims(mockFile);
checks.push({
  name: "default reconcile trims only tails of groups present in the file",
  run: () =>
    trims.length === 2 &&
    trims.some((t) => t.docId === 1 && t.page === 1 && t.maxIdx === 1) &&
    trims.some((t) => t.docId === 2 && t.page === null && t.maxIdx === 0),
  detail: `trims=${JSON.stringify(trims)}`,
});
checks.push({
  name: "default reconcile never targets dropped pages or absent documents",
  run: () => !trims.some((t) => (t.docId === 1 && t.page === 2) || t.docId === 3),
  detail:
    "partial ingestion must stay safe: only (doc, page) groups in the file are trimmed",
});

const snapshot = planFullSnapshot(mockFile, mockDbChunks, mockDbDocs);
checks.push({
  name: "full snapshot deletes dropped-page rows, not just shrunken tails",
  run: () =>
    snapshot.staleChunkIds.includes(12) && snapshot.staleChunkIds.includes(13),
  detail: `staleChunkIds=${JSON.stringify(snapshot.staleChunkIds)}`,
});
checks.push({
  name: "full snapshot keeps every row still present in the file",
  run: () => [10, 11, 14].every((id) => !snapshot.staleChunkIds.includes(id)),
  detail: `staleChunkIds=${JSON.stringify(snapshot.staleChunkIds)}`,
});
checks.push({
  name: "full snapshot deletes exactly the documents absent from the file",
  run: () =>
    snapshot.absentDocs.length === 1 && snapshot.absentDocs[0].id === 3,
  detail: `absentDocs=${JSON.stringify(snapshot.absentDocs)}`,
});
checks.push({
  name: "full snapshot leaves absent-document chunks to the FK cascade",
  run: () => !snapshot.staleChunkIds.includes(15),
  detail:
    "absent docs are deleted as document rows (chunks cascade); their chunks must not double-appear in staleChunkIds",
});

// ----------------------------------------------------------------------------
// Rate limiting (pure helpers; the counters themselves are a live check)
// ----------------------------------------------------------------------------

checks.push({
  name: "client address prefers the platform header over a spoofable one",
  run: () =>
    clientAddress(
      new Headers({
        "x-vercel-forwarded-for": "198.51.100.7",
        "x-forwarded-for": "1.2.3.4, 198.51.100.7",
      })
    ) === "198.51.100.7",
  detail:
    "x-forwarded-for is client-settable; x-vercel-forwarded-for is written by the platform",
});
checks.push({
  name: "client address takes the leftmost x-forwarded-for entry",
  run: () =>
    clientAddress(new Headers({ "x-forwarded-for": " 203.0.113.9 , 10.0.0.1" })) ===
    "203.0.113.9",
  detail: "the originating client is the first hop, not the last proxy",
});
checks.push({
  name: "client address falls back to a shared bucket with no headers",
  run: () => clientAddress(new Headers()) === "unknown",
  detail:
    "a host that forwards nothing at all must still land in some bucket, not escape the cap",
});
checks.push({
  name: "client key stores a salted digest rather than the address",
  run: () => {
    const headers = new Headers({ "x-real-ip": "203.0.113.9" });
    const key = clientKey(headers, { RATE_LIMIT_SALT: "pepper" });
    const other = clientKey(headers, { RATE_LIMIT_SALT: "other" });
    return (
      /^[0-9a-f]{16}$/.test(key) &&
      !key.includes("203") &&
      key !== other &&
      key === clientKey(headers, { RATE_LIMIT_SALT: "pepper" })
    );
  },
  detail: "must be stable per address, salt-dependent, and contain no raw IP",
});
checks.push({
  name: "limits fall back to the default on unusable env values",
  run: () =>
    [undefined, "", "   ", "abc", "-5", "NaN"].every(
      (raw) => parseLimit(raw, 10) === 10
    ) &&
    parseLimit("0", 10) === 0 &&
    parseLimit("25", 10) === 25 &&
    parseLimit("25.9", 10) === 25,
  detail:
    "a typo must not silently remove the cap; an explicit 0 must still disable it",
});
checks.push({
  name: "limits read every cap from the environment",
  run: () => {
    const limits = rateLimits({
      RATE_LIMIT_IP_PER_MINUTE: "3",
      RATE_LIMIT_IP_PER_DAY: "30",
      RATE_LIMIT_GLOBAL_PER_DAY: "300",
    });
    const defaults = rateLimits({});
    return (
      limits.ipMinute === 3 &&
      limits.ipDay === 30 &&
      limits.globalDay === 300 &&
      defaults.ipMinute === DEFAULT_RATE_LIMITS.ipMinute &&
      defaults.ipDay === DEFAULT_RATE_LIMITS.ipDay &&
      defaults.globalDay === DEFAULT_RATE_LIMITS.globalDay
    );
  },
  detail: "each cap has its own override and its own default",
});
checks.push({
  name: "refusal copy names the right window and reads as a message",
  run: () => {
    const burst = rateLimitMessage({
      allowed: false,
      scope: "ip_minute",
      retryAfter: 1,
      ipMinute: 11,
      ipDay: 11,
      globalDay: 0,
      degraded: false,
    });
    const daily = rateLimitMessage({
      allowed: false,
      scope: "ip_day",
      retryAfter: 3600,
      ipMinute: 1,
      ipDay: 101,
      globalDay: 0,
      degraded: false,
    });
    const global = rateLimitMessage({
      allowed: false,
      scope: "global_day",
      retryAfter: 60,
      ipMinute: 1,
      ipDay: 1,
      globalDay: 2001,
      degraded: false,
    });
    return (
      burst.includes("1 second.") &&
      daily.includes("60 minutes") &&
      global.includes("everyone") &&
      [burst, daily, global].every((m) => !/\b(429|scope|ip_)/.test(m))
    );
  },
  detail:
    "this text is shown to the user verbatim, so it must not leak scope names or status codes",
});
checks.push({
  name: "refusal response carries Retry-After and the plain-text body",
  run: () => {
    const response = rateLimitResponse({
      allowed: false,
      scope: "ip_minute",
      retryAfter: 42,
      ipMinute: 11,
      ipDay: 11,
      globalDay: 0,
      degraded: false,
    });
    return (
      response.status === 429 &&
      response.headers.get("retry-after") === "42" &&
      response.headers.get("x-ratelimit-scope") === "ip_minute" &&
      (response.headers.get("content-type") ?? "").startsWith("text/plain")
    );
  },
  detail:
    "the AI SDK surfaces a non-OK body as error.message, so it must be plain text",
});

checks.push({
  name: "extractTranscriptMetadata normalizes explicit Kinley variants and dates from headers",
  run: () => {
    const cases: Array<{
      title: string;
      content: string;
      speaker: string | null;
      date: string | null;
    }> = [
      {
        title: "Day of the Lord",
        content:
          "1) SPRING, 1964: THE DAY OF THE LORD by Dr.Henry Clifford Kinley Los Angeles, California recorded by Dr. Carl F Gross on reel to reel recorder",
        speaker: "Dr. Henry Clifford Kinley",
        date: "Spring 1964",
      },
      {
        title: "Old and New Covenant",
        content:
          "10) MARCH, 1968: OLD AND NEW COVENANT by Henry Clifford Kinley Los Angeles, California Recorder by Dr. Carl F. Gross on reel-to-reel recorder",
        speaker: "Dr. Henry Clifford Kinley",
        date: "March 1968",
      },
      {
        title: "1958 Video",
        content:
          "1) 1958 VIDEO SPEAKER: DR.H. C.KINLEY , DEAN, IDMR READER: DR. CARL GROSS TYPE: START 9-28-1993 APPROVED BY: L GREER DATE: 10-12-1993 DR.KINLEY : Now...",
        speaker: "Dr. Henry Clifford Kinley",
        date: "1958",
      },
      {
        title: "Church is the Body of Yahshua",
        content:
          "PLEASE NOTE Black Dr. Kinley Transcript Book ... THE FOLLOWING IS THE TRANSCRIPT OF THE COMPLETE CLASS SESSION: 12) JULY 24,1971: 71 CONVENTION : THE CHURCH IS THE BODY OF YAHSHUA by Dr. Henry Clifford Kinley Beverly Hills Hilton",
        speaker: "Dr. Henry Clifford Kinley",
        date: "July 24, 1971",
      },
      {
        title: "Come Out of Babylon",
        content:
          "10) 1966/1967: COME OUT OF BABYLON by Dr. Henry Clifford Kinley recorded by Dr. Carl F. Gross",
        speaker: "Dr. Henry Clifford Kinley",
        date: "1966 or 1967",
      },
      {
        title: "Creation by Yahshua",
        content:
          "21) LATE 1971, EARLY 1972: CREATION BY YAHSHUA by Dr. Henry Clifford Kinley Late 1971 or early 1972 Los Angeles",
        speaker: "Dr. Henry Clifford Kinley",
        date: "Late 1971 or early 1972",
      },
      {
        title: "Day of Yahweh: Spirit, Soul, Body",
        content:
          "3) EARLY 60’S THE DAY OF THE YAHWEH: by Dr. Henry C. Kinley early 60’s Springfield, Ohio",
        speaker: "Dr. Henry Clifford Kinley",
        date: "Early 1960s",
      },
      {
        title: "Intercession: Rightly Dividing the Word of Truth",
        content:
          "19) 1966 – 1968 : INTERCESSION; RIGHTLY DIVIDING THE WORD OF TRUTH by Dr. Henry Clifford Kinley audio recording received from Lamar Greer",
        speaker: "Dr. Henry Clifford Kinley",
        date: "1966\u20131968",
      },
      {
        title: "Mystery of Iniquity: Man is Ignorant of Purpose (Mark of the Beast; Jealousy)",
        content:
          "21) MAY 5 or 12,1968: MYSTERY OF INIQUITY by Dr. Henry Clifford Kinley Los Angeles",
        speaker: "Dr. Henry Clifford Kinley",
        date: "May 5 or 12, 1968",
      },
      {
        title: "Truth Through Dr. Kinley's Vision",
        content:
          "32) A SUNDAY MORNING IN 1974/1975: TRUTH THROUGH DR. KINLEY’S VISION by Dr. Henry Clifford Kinley recorded by Dr. Carl F. Gross",
        speaker: "Dr. Henry Clifford Kinley",
        date: "1974 or 1975",
      },
      {
        title: "Two Exoduses Before the Genesis",
        content:
          "23) AFTERNOON SESSION OF A CONVENTION: TWO EXODUSES BEFORE THE GENESIS by Dr. Henry Clifford Kinley audio cassette recording received from Lamar Greer Catalog#: 69 EX",
        speaker: "Dr. Henry Clifford Kinley",
        date: null,
      },
      {
        title: "Understanding the Pattern in its Real Terms",
        content:
          "11) 6/67: UNDERSTANDING THE PATTERN IN IT’S REAL TERMS by Dr. Henry Clifford Kinley June, 1967 (Sunday morning class) Los Angeles",
        speaker: "Dr. Henry Clifford Kinley",
        date: "June 1967",
      },
    ];

    return cases.every((tc) => {
      const got = extractTranscriptMetadata(tc.title, tc.content);
      return got.speaker === tc.speaker && got.date === tc.date;
    });
  },
  detail:
    "explicit Kinley headers, approval-date traps, errata preambles, and approximate dates must normalize cleanly",
});

checks.push({
  name: "raw header parser never infers speaker from recorder, location, attendance, or body prose",
  run: () => {
    const recorderOnly = extractHeaderRegion(
      "9) 1967: SAMPLE LECTURE Los Angeles recorded by Dr. Carl F. Gross on reel recorder"
    );
    const locationAndPresent = extractHeaderRegion(
      "23) DECEMBER 25, 1973: CARNAL MIND DEFINED CATALOG NUMBER: 73.1225 DATE: Christmas Day, December 25, 1973 LOCATION: Dr. Kinley’s apartment, 3407 West 21st Street PRESENT ON TAPE: Dr. Henry C. Kinley, Dr. Sandra Giragosian"
    );
    const bodyProse = extractHeaderRegion(
      "19) FEBRUARY 21, 1971: LOVE AND LUST Printed by Los Angeles Public Relations. Dr. Kinley : Thank you ever so much. Now Dr. Mathess, now, he preached."
    );
    const conflictDate = extractHeaderRegion(
      "2) DECEMBER 6, 1958: MINISTERS’ MEETING by Dr. Henry Clifford Kinley December 7, 1958 Los Angeles"
    );

    return (
      parseHeaderSpeaker(recorderOnly) === null &&
      parseHeaderSpeaker(locationAndPresent) === null &&
      parseHeaderSpeaker(bodyProse) === null &&
      parseHeaderDate(conflictDate) === null
    );
  },
  detail:
    "unattributed headers and conflicting header dates must return null without an explicit override",
});

checks.push({
  name: "reviewed overrides resolve ambiguous/owner-confirmed cases and chunkTranscript ignores bad raw metadata",
  run: () => {
    const debate = extractTranscriptMetadata(
      "Debate with the Church of Christ",
      "3) DECEMBER 9, 10, 1963: DEBATE WITH THE CHURCH OF CHRIST DISPUTANTS: RN HOGAN AND DR. HENRY C. KINLEY recorded by Dr. Carl F. Gross"
    );
    const ministers = extractTranscriptMetadata(
      "1958 Ministers Meeting Before First Class in Los Angeles (December 6, 1958)",
      "2) DECEMBER 6, 1958: MINISTERS’ MEETING by Dr. Henry Clifford Kinley December 7, 1958 Los Angeles"
    );
    const spiritual = extractTranscriptMetadata(
      "Spiritual Covenant by Faith",
      "7) * 19 66: SPIRITUAL COVENANT BY FAITH * by Henry Clifford Kinley Los Angeles recorded by Dr. Carl F. Gross"
    );
    const chunks = chunkTranscript({
      title: "Love and Lust",
      speaker: "much. Now Dr. Mathess, now, he preached.",
      date: "DATE: garbage",
      url: "https://idmr.net/love-and-lust",
      content:
        "19) FEBRUARY 21, 1971: LOVE AND LUST Printed by Los Angeles Public Relations. Dr. Kinley : Thank you ever so much for coming tonight to hear this lecture.",
    });

    return (
      debate.speaker === "Dr. Henry Clifford Kinley and R.N. Hogan" &&
      debate.date === "December 9-10, 1963" &&
      ministers.speaker === "Dr. Henry Clifford Kinley" &&
      ministers.date === "December 6, 1958" &&
      spiritual.speaker === "Dr. Henry Clifford Kinley" &&
      spiritual.date === "1966" &&
      chunks.length > 0 &&
      chunks[0].speaker === "Dr. Henry Clifford Kinley" &&
      chunks[0].date === "February 21, 1971"
    );
  },
  detail:
    "overrides must apply deterministically and chunkTranscript must not pass through scraped speaker/date garbage",
});

checks.push({
  name: "planMetadataUpdates enforces exact title count/match and rollback restores prior values",
  run: () => {
    const targets = [
      { title: "Lecture A", speaker: "Dr. Henry Clifford Kinley", date: "1966" },
      { title: "Lecture B", speaker: "Multiple speakers", date: "July 15, 1967" },
    ];
    const dbRows = [
      { id: 10, source: "transcript" as const, title: "Lecture A", speaker: "by Dr. Carl", date: null },
      { id: 11, source: "transcript" as const, title: "Lecture B", speaker: "Multiple speakers", date: "July 15, 1967" },
    ];

    const plan = planMetadataUpdates(targets, dbRows, {
      expectedCount: 2,
      validateOverrides: false,
    });
    if (plan.matchedCount !== 2 || plan.changes.length !== 1 || plan.unchangedCount !== 1) {
      return false;
    }

    let abortedOnCount = false;
    try {
      planMetadataUpdates(targets, dbRows, { expectedCount: 98, validateOverrides: false });
    } catch {
      abortedOnCount = true;
    }

    let abortedOnMismatch = false;
    try {
      planMetadataUpdates(
        targets,
        [dbRows[0], { ...dbRows[1], title: "Lecture C" }],
        { expectedCount: 2, validateOverrides: false }
      );
    } catch {
      abortedOnMismatch = true;
    }

    const backup = { createdAt: "2026-12-24T00:00:00.000Z", expectedCount: 2, rows: dbRows };
    const afterUpdate = [
      { ...dbRows[0], speaker: "Dr. Henry Clifford Kinley", date: "1966" },
      dbRows[1],
    ];
    const rollbackPlan = planMetadataRollback(backup, afterUpdate);
    const sql = renderRollbackSql(backup);

    return (
      abortedOnCount &&
      abortedOnMismatch &&
      rollbackPlan.changes.length === 1 &&
      rollbackPlan.changes[0].nextSpeaker === "by Dr. Carl" &&
      rollbackPlan.changes[0].nextDate === null &&
      sql.includes("BEGIN;") &&
      sql.includes("WHERE id = 10 AND source = 'transcript' AND title = 'Lecture A';") &&
      sql.includes("COMMIT;")
    );
  },
  detail:
    "metadata updater must abort on count/title mismatches and produce an exact rollback plan and SQL",
});

checks.push({
  name: "parseUpdateArgs rejects --rollback with missing path or another flag",
  run: () => {
    const def = parseUpdateArgs([]);
    const withApply = parseUpdateArgs(["--apply"]);
    const rbDry = parseUpdateArgs(["--rollback", "data/backups/snap.json"]);
    const rbApply = parseUpdateArgs([
      "--rollback",
      "data/backups/snap.json",
      "--apply",
    ]);

    const badCases = [
      ["--rollback"],
      ["--rollback", "--apply"],
      ["--rollback", "-f"],
      ["--rollback", "   "],
    ];
    const allRejected = badCases.every((args) => {
      try {
        parseUpdateArgs(args);
        return false;
      } catch {
        return true;
      }
    });

    return (
      def.apply === false &&
      def.rollbackPath === null &&
      withApply.apply === true &&
      withApply.rollbackPath === null &&
      rbDry.apply === false &&
      rbDry.rollbackPath === "data/backups/snap.json" &&
      rbApply.apply === true &&
      rbApply.rollbackPath === "data/backups/snap.json" &&
      allRejected
    );
  },
  detail:
    "--rollback must never silently fall through to a forward update when its path argument is missing or followed by another flag",
});

checks.push({
  name: "getTextbookAttribution maps all volume boundaries, front matter, missing page, and transcripts",
  run: () => {
    const expected: Array<[string, number | null | undefined, string | null, string | null]> = [
      ["textbook", 22, null, null],
      ["textbook", 23, "I", "Dr. Henry Clifford Kinley"],
      ["textbook", 152, "I", "Dr. Henry Clifford Kinley"],
      ["textbook", 153, "II", "Dr. Henry Clifford Kinley"],
      ["textbook", 206, "II", "Dr. Henry Clifford Kinley"],
      ["textbook", 207, "III", "Dr. Robert Harris"],
      ["textbook", 335, "III", "Dr. Robert Harris"],
      ["textbook", 336, "IV", "Dr. Henry Clifford Kinley"],
      ["textbook", null, null, null],
      ["textbook", undefined, null, null],
      ["transcript", 250, null, null],
    ];
    return expected.every(([source, page, vol, author]) => {
      const got = getTextbookAttribution(source, page);
      return got.volume === vol && got.author === author;
    });
  },
  detail:
    "textbook PDF page ranges must map deterministically to Volumes I-IV and credit Dr. Robert Harris only for Volume III",
});

let failed = 0;
for (const check of checks) {
  if (check.run()) continue;
  failed++;
  console.error(`✗ ${check.name}\n  ${check.detail}`);
}

if (failed > 0) {
  console.error(`\n${failed}/${checks.length} pipeline checks FAILED`);
  process.exit(1);
}

console.log(`✓ pipeline: all ${checks.length} checks pass`);
