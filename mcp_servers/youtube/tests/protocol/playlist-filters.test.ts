import { expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { matches, type VideoFilter } from "../../src/filter.ts";
import { createReader } from "../../src/reader.ts";
import { createServer } from "../../src/server.ts";
import { resultSchema } from "../../src/youtube/normalize.ts";
import { captureDiagnostics } from "../fixtures/diagnostic-capture.ts";
import { libraryServer } from "../fixtures/library-server.ts";

const video = (
  fields: {
    title?: string;
    channel_name?: string;
    duration_seconds?: number;
  } = {},
) => ({
  video_id: null,
  title: null,
  url: null,
  channel_name: null,
  availability: null,
  watched_percent: null,
  duration_seconds: null,
  ...fields,
});

test("text matches anywhere, ignoring case and Unicode form but not accents", () => {
  const cases: [title: string, text: string, hit: boolean][] = [
    ["Learn RUST fast", "rust f", true],
    ["rust fast", "fast rust", false],
    ["abc", ".", false],
    ["\u1112\u1161\u11ab\u1100\u1173\u11af", "\ud55c\uae00", true],
    ["\ud55c\uae00", "\u1112\u1161\u11ab\u1100\u1173\u11af", true],
    ["ㅋㅋㅋㅠㅠ", "ㅋㅋㅋ", true],
    ["ㅋㅠ", "큐", false],
    ["ＦＩＸ", "fix", true],
    ["Straße", "STRASSE", true],
    ["STRASSE", "straße", true],
    ["STRAẞE", "straße", true],
    ["ΟΔΟΣ", "οδος", true],
    ["Café", "cafe", false],
    ["[Private video]", "private", true],
  ];
  for (const [title, text, hit] of cases) {
    expect({
      title,
      text,
      hit: matches({ title_contains: text }, video({ title })),
    }).toEqual({ title, text, hit });
    expect({
      title,
      text,
      hit: matches(
        { channel_name_contains: text },
        video({ channel_name: title }),
      ),
    }).toEqual({ title, text, hit });
  }
});

test("bounds are inclusive and every condition must hold", () => {
  const range = { min_duration_seconds: 60, max_duration_seconds: 120 };
  expect(
    [59, 60, 120, 121].filter((duration_seconds) =>
      matches(range, video({ duration_seconds })),
    ),
  ).toEqual([60, 120]);
  const both = { title_contains: "a", channel_name_contains: "b" };
  expect(matches(both, video({ title: "a", channel_name: "b" }))).toBe(true);
  expect(matches(both, video({ title: "a", channel_name: "x" }))).toBe(false);
  expect(matches(both, video({ title: "x", channel_name: "b" }))).toBe(false);
});

test("a null value fails only the filter on that value", () => {
  const filters: [VideoFilter, ReturnType<typeof video>][] = [
    [{ title_contains: "a" }, video({ title: "a" })],
    [{ channel_name_contains: "a" }, video({ channel_name: "a" })],
    [{ min_duration_seconds: 0 }, video({ duration_seconds: 0 })],
    [{ max_duration_seconds: 9 }, video({ duration_seconds: 9 })],
  ];
  for (const [filter, met] of filters)
    expect({
      filter,
      met: matches(filter, met),
      empty: matches(filter, video()),
    }).toEqual({ filter, met: true, empty: false });
});

test("a filtered tool call returns whole items and logs no filter text", async () => {
  const f = await libraryServer();
  const diagnostics = captureDiagnostics();
  const entry = (videoId: string, channel: string, lengthSeconds: string) => ({
    playlistVideoRenderer: {
      videoId,
      title: { simpleText: "Private words" },
      shortBylineText: { simpleText: channel },
      lengthSeconds,
    },
  });
  const contents = [
    entry("v0000000001", "Secret channel", "60"),
    entry("v0000000002", "Other", "60"),
    entry("v0000000003", "Secret channel", "61"),
    entry("v0000000004", "Secret channel", "30"),
  ];
  const reader = createReader({
    cdpUrl: f.browser.url,
    async network(request) {
      const { browseId } = await request.clone().json();
      return browseId === "VLPLx"
        ? Response.json({
            contents: { playlistVideoListRenderer: { contents } },
          })
        : f.network(request);
    },
  });
  const server = createServer(reader, { logger: diagnostics.logger });
  const client = new Client({ name: "playlist-filters-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const read = async (cursor?: string) =>
    resultSchema.parse(
      (
        await client.callTool({
          name: "youtube_get_playlist",
          arguments: {
            playlist_id: "PLx",
            title_contains: "private words",
            channel_name_contains: "secret",
            max_duration_seconds: 60,
            limit: 1,
            ...(cursor ? { cursor } : {}),
          },
        })
      ).structuredContent,
    );
  try {
    await server.connect(a);
    await client.connect(b);
    const first = await read();
    expect(first.items).toMatchObject([
      {
        video_id: "v0000000001",
        title: "Private words",
        channel_name: "Secret channel",
        duration_seconds: 60,
      },
    ]);
    const second = await read(first.next_cursor!);
    expect(second.items).toMatchObject([{ video_id: "v0000000004" }]);
    expect(second.has_more).toBe(false);
  } finally {
    await client.close();
    await server.close();
    f.close();
  }
  const records = await diagnostics.finish();
  expect(
    records.filter((record) => record.event === "request.end"),
  ).toHaveLength(2);
  expect(JSON.stringify(records)).not.toMatch(/private|secret/i);
});
