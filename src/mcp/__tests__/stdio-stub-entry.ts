import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { DocumentNotFoundError, type RetrievalClient } from "../../lib/retrieval-core";
import { createMcpServer } from "../server";

// Deterministic stdio server fixture for offline CI integration testing.
const stubRetrieval: Pick<
  RetrievalClient,
  "searchByContent" | "findDocument" | "searchWithinDocument"
> = {
  async searchByContent(_query, options) {
    return [
      {
        content: "STUB_PASSAGE_TEXT: Woman at the Well excerpt for citation.",
        source: "transcript",
        title: "Woman at the Well",
        speaker: "Dr. Henry C. Kinley",
        date: "1971",
        url: "https://idmr.net/transcripts/woman-at-the-well",
        chunk_index: 0,
        similarity: 0.049,
      },
    ].slice(0, options?.limit ?? 15);
  },
  async findDocument(ref, options) {
    const limit = options?.limit ?? 8;
    const offset = options?.offset ?? 0;
    if (ref === "the sunday morning tape") {
      return {
        status: "ambiguous",
        candidates: [
          { title: "Truth Through Dr. Kinley's Vision", source: "transcript" },
          { title: "Sunday Morning 1973", source: "transcript" },
        ],
      };
    }
    return {
      status: "found",
      document: {
        title: "Carnal Mind Defined",
        source: "transcript",
        url: "https://idmr.net/transcripts/carnal-mind-defined",
      },
      chunks: [
        {
          content: "STUB_CARNAL_MIND_PASSAGE",
          source: "transcript",
          title: "Carnal Mind Defined",
          url: "https://idmr.net/transcripts/carnal-mind-defined",
          chunk_index: offset,
          similarity: 1.0,
        },
      ],
      totalChunks: 10,
      offset,
      limit,
      hasMore: offset + 1 < 10,
    };
  },
  async searchWithinDocument(_query, title) {
    if (title !== "Carnal Mind Defined") {
      throw new DocumentNotFoundError(title);
    }
    return [
      {
        content: "STUB_WITHIN_LECTURE_PASSAGE",
        source: "transcript",
        title: "Carnal Mind Defined",
        url: "https://idmr.net/transcripts/carnal-mind-defined",
        chunk_index: 2,
        similarity: 0.85,
      },
    ];
  },
};

async function main() {
  const server = createMcpServer({ retrieval: stubRetrieval });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
