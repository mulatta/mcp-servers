import { expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createReader } from "../../src/reader.ts";
import { createServer } from "../../src/server.ts";
import { resultSchemas } from "../../src/results.ts";
import { captureDiagnostics } from "../fixtures/diagnostic-capture.ts";
import { libraryServer } from "../fixtures/library-server.ts";

const historyPage = (...ids: string[]) => ({
  contents: {
    twoColumnBrowseResultsRenderer: {
      tabs: [
        {
          tabRenderer: {
            selected: true,
            content: {
              sectionListRenderer: {
                contents: [
                  {
                    itemSectionRenderer: {
                      contents: ids.map((videoId) => ({
                        videoRenderer: {
                          videoId,
                          title: { simpleText: "Fixture" },
                        },
                      })),
                    },
                  },
                ],
              },
            },
          },
        },
      ],
    },
  },
});

async function connect(answer: unknown) {
  const f = await libraryServer();
  const diagnostics = captureDiagnostics();
  const bodies: Record<string, unknown>[] = [];
  const reader = createReader({
    cdpUrl: f.browser.url,
    async network(request) {
      const body = await request.clone().json();
      bodies.push(body);
      return body.browseId === "FEhistory"
        ? Response.json(answer)
        : f.network(request);
    },
  });
  const server = createServer(reader, { logger: diagnostics.logger });
  const client = new Client({ name: "history-search-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return {
    bodies,
    diagnostics,
    call: (args: Record<string, unknown>) =>
      client.callTool({ name: "youtube_get_watch_history", arguments: args }),
    async close() {
      await client.close();
      await server.close();
      f.close();
    },
  };
}

test("a history search sends the trimmed query to YouTube", async () => {
  const c = await connect(historyPage("v0000000001"));
  try {
    const found = await c.call({ query: "  two words " });
    expect(
      resultSchemas.youtube_get_watch_history.parse(found.structuredContent)
        .items,
    ).toMatchObject([{ video_id: "v0000000001" }]);
    expect(c.bodies.at(-1)).toMatchObject({
      browseId: "FEhistory",
      query: "two words",
    });
    await c.call({});
    expect(c.bodies.at(-1)).toMatchObject({ browseId: "FEhistory" });
    expect(c.bodies.at(-1)).not.toHaveProperty("query");
  } finally {
    await c.close();
  }
});

test("the watch history keeps a video watched twice", async () => {
  const watched = ["v0000000001", "v0000000002", "v0000000001"];
  const c = await connect(historyPage(...watched));
  try {
    for (const args of [{}, { query: "words" }]) {
      const read = await c.call(args);
      expect(
        resultSchemas.youtube_get_watch_history.parse(read.structuredContent)
          .items,
      ).toMatchObject(watched.map((video_id) => ({ video_id })));
    }
  } finally {
    await c.close();
  }
});

test("a blank or overlong history query is refused before any request", async () => {
  const c = await connect(historyPage());
  try {
    for (const query of ["", "   ", "a".repeat(201)]) {
      const refused = await c.call({ query });
      expect(refused.isError).toBe(true);
      expect(JSON.stringify(refused.content)).toContain("at query");
    }
    expect(c.bodies).toEqual([]);
    expect((await c.call({ query: "a".repeat(200) })).isError).toBeFalsy();
  } finally {
    await c.close();
  }
});

test("a history search cursor continues only the same query", async () => {
  const c = await connect(historyPage("v0000000001", "v0000000002"));
  try {
    const first = await c.call({ query: "words", limit: 1 });
    const cursor = resultSchemas.youtube_get_watch_history.parse(
      first.structuredContent,
    ).next_cursor;
    expect(cursor).not.toBeNull();
    for (const changed of [{ query: "other" }, {}])
      expect(
        JSON.stringify(await c.call({ ...changed, limit: 1, cursor })),
      ).toContain("CURSOR_INVALID");
    const next = await c.call({ query: "words", limit: 1, cursor });
    expect(
      resultSchemas.youtube_get_watch_history.parse(next.structuredContent),
    ).toMatchObject({
      items: [{ video_id: "v0000000002" }],
      has_more: false,
    });
  } finally {
    await c.close();
  }
});

test("a history search without a match is a complete empty list", async () => {
  const c = await connect(historyPage());
  try {
    const none = await c.call({ query: "words" });
    expect(none.structuredContent).toMatchObject({
      items: [],
      next_cursor: null,
      has_more: false,
    });
  } finally {
    await c.close();
  }
});

test("debug logs never hold the history query", async () => {
  const c = await connect(historyPage("v0000000001", "v0000000002"));
  try {
    const first = await c.call({ query: "private words", limit: 1 });
    const cursor = resultSchemas.youtube_get_watch_history.parse(
      first.structuredContent,
    ).next_cursor;
    await c.call({ query: "private other", limit: 1, cursor });
    await c.call({ query: "private ".repeat(30) });
  } finally {
    await c.close();
  }
  const records = await c.diagnostics.finish();
  expect(
    records
      .filter((record) => record.event === "request.end")
      .map((record) => record.outcome),
  ).toEqual(["ok", "error"]);
  expect(JSON.stringify(records)).not.toContain("private");
});
