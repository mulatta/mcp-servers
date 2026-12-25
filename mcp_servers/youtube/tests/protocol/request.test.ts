import { expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  cursorKey,
  newCursor,
  readTools,
  type ReadArguments,
  type ReadRequest,
} from "../../src/request.ts";
import {
  createServer,
  toolNames,
  type Reader,
  type ToolName,
} from "../../src/server.ts";
import type { Logger } from "../../src/observability/logger.ts";
import { browseBody } from "../../src/youtube/source.ts";
import { captureDiagnostics } from "../fixtures/diagnostic-capture.ts";

const channel_id = "UCfixture000000000000001";

async function connect(logger?: Logger) {
  const requests: ReadRequest[] = [];
  const reader: Reader = async (request) => {
    requests.push(request);
    return {
      account_id: "UCaaaaaaaaaaaaaaaaaaaaaa",
      items: [],
      next_cursor: null,
      has_more: false,
    };
  };
  const server = createServer(reader, { logger });
  const client = new Client({ name: "request-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return {
    client,
    requests,
    close: () => Promise.all([client.close(), server.close()]),
  };
}

test("a client sees one flat closed object per read tool", async () => {
  const { client, close } = await connect();
  const paging = {
    limit: { type: "integer", minimum: 1, maximum: 100, default: 50 },
    cursor: { type: "string", minLength: 1, maxLength: 256 },
  };
  const playlist_id = { type: "string", pattern: "^[A-Za-z0-9_-]{2,150}$" };
  const text = { type: "string", minLength: 1, maxLength: 200 };
  const seconds = {
    type: "integer",
    minimum: 0,
    maximum: Number.MAX_SAFE_INTEGER,
  };
  const filters = {
    title_contains: text,
    channel_name_contains: text,
    min_duration_seconds: seconds,
    max_duration_seconds: seconds,
  };
  const video_id = { type: "string", pattern: "^[A-Za-z0-9_-]{11}$" };
  const flat = (properties: object, required?: string[]) => ({
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    additionalProperties: false,
    properties,
    ...(required ? { required } : {}),
  });
  try {
    const published = Object.fromEntries(
      (await client.listTools()).tools.map((tool) => [
        tool.name,
        tool.inputSchema,
      ]),
    );
    expect(published).toEqual({
      youtube_list_playlists: flat(paging),
      youtube_get_playlist: flat({ ...paging, playlist_id, ...filters }, [
        "playlist_id",
      ]),
      youtube_get_watch_later: flat({ ...paging, ...filters }),
      youtube_get_liked_videos: flat(paging),
      youtube_get_watch_history: flat({ ...paging, query: text }),
      youtube_list_subscriptions: flat(paging),
      youtube_get_channel_videos: flat(
        {
          ...paging,
          channel_id: { type: "string", pattern: "^UC[A-Za-z0-9_-]{22}$" },
          sort: { type: "string", enum: ["latest", "popular", "oldest"] },
          query: text,
        },
        ["channel_id"],
      ),
      youtube_get_subscription_feed: flat(paging),
      youtube_get_home_feed: flat(paging),
      youtube_get_up_next: flat({ ...paging, video_id }, ["video_id"]),
      youtube_get_notifications: flat(paging),
      youtube_get_comments: flat(
        {
          ...paging,
          video_id,
          sort: { type: "string", enum: ["top", "newest"] },
        },
        ["video_id"],
      ),
      youtube_get_comment_replies: flat(
        {
          ...paging,
          video_id,
          comment_id: { type: "string", pattern: "^Ug[A-Za-z0-9_-]{8,60}$" },
        },
        ["video_id", "comment_id"],
      ),
      youtube_get_playlist_details: flat({ playlist_id }, ["playlist_id"]),
    });
  } finally {
    await close();
  }
});

test("a call reaches the reader as one parsed request", async () => {
  const { client, requests, close } = await connect();
  const received = async (name: string, args: Record<string, unknown>) => {
    await client.callTool({ name, arguments: args });
    return requests.at(-1);
  };
  try {
    expect(
      await received("youtube_get_playlist", { playlist_id: "PLx" }),
    ).toEqual({
      tool: "youtube_get_playlist",
      limit: 50,
      cursor: null,
      source: { kind: "videos", playlist_id: "PLx" },
      filter: null,
    });
    expect(
      await received("youtube_get_watch_later", {
        title_contains: " two words ",
        min_duration_seconds: 0,
      }),
    ).toMatchObject({
      filter: { title_contains: "two words", min_duration_seconds: 0 },
    });
    expect(
      await received("youtube_get_playlist_details", { playlist_id: "PLx" }),
    ).toEqual({ tool: "youtube_get_playlist_details", playlist_id: "PLx" });
  } finally {
    await close();
  }
});

test("a refused argument is named and its text is not repeated", async () => {
  const { client, close } = await connect();
  const mistakes: [ToolName, Record<string, unknown>, RegExp][] = [
    ["youtube_get_watch_later", { title_contains: "  " }, /at title_contains/],
    [
      "youtube_get_watch_later",
      { channel_name_contains: "private words ".repeat(20) },
      /at channel_name_contains/,
    ],
    [
      "youtube_get_playlist",
      {
        playlist_id: "PLx",
        min_duration_seconds: 61,
        max_duration_seconds: 60,
      },
      /min_duration_seconds must not exceed max_duration_seconds/,
    ],
    [
      "youtube_get_watch_later",
      { min_duration_seconds: 1, max_duration_seconds: 0 },
      /min_duration_seconds must not exceed max_duration_seconds/,
    ],
    [
      "youtube_get_watch_later",
      { max_duration_seconds: -1 },
      /at max_duration_seconds/,
    ],
    ["youtube_get_channel_videos", { channel_id, query: "  " }, /at query/],
    [
      "youtube_get_channel_videos",
      { channel_id, sort: "latest", query: "private words" },
      /Give sort or query, not both/,
    ],
    [
      "youtube_get_channel_videos",
      { channel_id, sort: "views" },
      /"latest"\|"popular"\|"oldest"/,
    ],
    ["youtube_get_playlist", { playlist_id: "WL", sort: "oldest" }, /"sort"/],
    [
      "youtube_get_channel_videos",
      { channel_id, query: "private words ".repeat(20) },
      /at query/,
    ],
    [
      "youtube_get_liked_videos",
      { title_contains: "private words" },
      /"title_contains"/,
    ],
  ];
  try {
    for (const [name, args, message] of mistakes) {
      const result = await client.callTool({ name, arguments: args });
      const answer = JSON.stringify(result.content).replaceAll('\\"', '"');
      expect({ args, isError: result.isError, answer }).toEqual({
        args,
        isError: true,
        answer: expect.stringMatching(message),
      });
      expect(answer).not.toContain("private words");
    }
  } finally {
    await close();
  }
});

test("a cursor the server could not have issued is CURSOR_INVALID and logged", async () => {
  const diagnostics = captureDiagnostics();
  const { client, requests, close } = await connect(diagnostics.logger);
  const cursor = newCursor();
  const read = (value: string) =>
    client.callTool({
      name: "youtube_get_watch_later",
      arguments: { cursor: value },
    });
  try {
    await read(cursor);
    expect(requests).toMatchObject([{ cursor }]);
    for (const wrong of ["bad", cursor.toUpperCase()]) {
      const result = await read(wrong);
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result)).toContain("CURSOR_INVALID");
    }
  } finally {
    await close();
  }
  const records = await diagnostics.finish();
  expect(
    records
      .filter((record) => record.event === "request.end")
      .map(({ outcome, code }) => ({ outcome, code })),
  ).toMatchObject([
    { outcome: "ok" },
    { outcome: "error", code: "CURSOR_INVALID" },
    { outcome: "error", code: "CURSOR_INVALID" },
  ]);
});

test("each list tool browses its own upstream page", () => {
  const body = (
    name: Exclude<
      ToolName,
      `youtube_get_comment${string}` | "youtube_get_up_next"
    >,
    args: object = {},
  ) => browseBody(readTools[name].parse(args).source);
  expect(body("youtube_list_playlists")).toEqual({
    browseId: "FEplaylist_aggregation",
  });
  expect(
    body("youtube_get_playlist", { playlist_id: "PLx", title_contains: "a" }),
  ).toEqual({ browseId: "VLPLx" });
  expect(body("youtube_get_watch_later", { title_contains: "a" })).toEqual({
    browseId: "VLWL",
  });
  expect(body("youtube_get_liked_videos")).toEqual({ browseId: "VLLL" });
  expect(body("youtube_get_watch_history")).toEqual({ browseId: "FEhistory" });
  expect(body("youtube_list_subscriptions")).toEqual({
    browseId: "FEchannels",
  });
  expect(body("youtube_get_channel_videos", { channel_id })).toEqual({
    browseId: channel_id,
    params: "EgZ2aWRlb3PyBgQKAjoA",
  });
  expect(
    body("youtube_get_channel_videos", { channel_id, query: "a" }),
  ).toEqual({
    browseId: channel_id,
    params: "EgZzZWFyY2jyBgQKAloA",
    query: "a",
  });
  expect(body("youtube_get_subscription_feed")).toEqual({
    browseId: "FEsubscriptions",
  });
  expect(body("youtube_get_home_feed")).toEqual({
    browseId: "FEwhat_to_watch",
  });
  expect(body("youtube_get_notifications")).toEqual({
    browseId: "FEnotifications_inbox",
  });
});

const filterSamples = {
  title_contains: "a",
  channel_name_contains: "a",
  min_duration_seconds: 1,
  max_duration_seconds: 1,
};
const samples: {
  [N in ToolName]: {
    base: ReadArguments<N>;
    changed: Required<Omit<ReadArguments<N>, "cursor">>;
  };
} = {
  youtube_list_playlists: { base: {}, changed: { limit: 2 } },
  youtube_get_playlist: {
    base: { playlist_id: "PLx" },
    changed: { limit: 2, playlist_id: "PLy", ...filterSamples },
  },
  youtube_get_watch_later: {
    base: {},
    changed: { limit: 2, ...filterSamples },
  },
  youtube_get_liked_videos: { base: {}, changed: { limit: 2 } },
  youtube_get_watch_history: { base: {}, changed: { limit: 2, query: "a" } },
  youtube_list_subscriptions: { base: {}, changed: { limit: 2 } },
  youtube_get_channel_videos: {
    base: { channel_id },
    changed: {
      limit: 2,
      channel_id: "UCfixture000000000000002",
      sort: "popular",
      query: "a",
    },
  },
  youtube_get_subscription_feed: { base: {}, changed: { limit: 2 } },
  youtube_get_home_feed: { base: {}, changed: { limit: 2 } },
  youtube_get_up_next: {
    base: { video_id: "v0000000001" },
    changed: { limit: 2, video_id: "v0000000002" },
  },
  youtube_get_notifications: { base: {}, changed: { limit: 2 } },
  youtube_get_comments: {
    base: { video_id: "v0000000001" },
    changed: { limit: 2, video_id: "v0000000002", sort: "newest" },
  },
  youtube_get_comment_replies: {
    base: { video_id: "v0000000001", comment_id: "Ugfixture1" },
    changed: { limit: 2, video_id: "v0000000002", comment_id: "Ugfixture2" },
  },
};

test("every argument but the cursor changes the cursor key", () => {
  const keys: string[] = [];
  for (const name of toolNames) {
    const { base, changed } = samples[name];
    const key = (args: object) => cursorKey(readTools[name].parse(args));
    expect(key({ ...base, cursor: newCursor() })).toBe(key(base));
    keys.push(key(base));
    for (const [field, value] of Object.entries(changed))
      keys.push(key({ ...base, [field]: value }));
  }
  expect(new Set(keys).size).toBe(keys.length);
});

test("two tools that read one list do not share a cursor key", () => {
  const { youtube_get_playlist: playlist, youtube_get_watch_later: later } =
    readTools;
  expect(cursorKey(playlist.parse({ playlist_id: "WL" }))).not.toBe(
    cursorKey(later.parse({})),
  );
});

test("equal bounds are accepted and a bound of zero is a filter", () => {
  const { parse } = readTools.youtube_get_watch_later;
  const zero = { min_duration_seconds: 0, max_duration_seconds: 0 };
  expect(parse(zero).filter).toEqual(zero);
});

test("two spellings of one filter share a cursor key", () => {
  const key = (args: object) =>
    cursorKey(readTools.youtube_get_watch_later.parse(args));
  expect(key({ max_duration_seconds: 9, title_contains: "a", limit: 50 })).toBe(
    key({ title_contains: " a ", max_duration_seconds: 9 }),
  );
});

test("latest is the order of a channel read without a sort", () => {
  const key = (args: object) =>
    cursorKey(
      readTools.youtube_get_channel_videos.parse({ channel_id, ...args }),
    );
  expect(key({ sort: "latest" })).toBe(key({}));
});
