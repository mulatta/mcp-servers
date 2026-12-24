import { expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import channelVideos from "../fixtures/library/channel-videos.json" with { type: "json" };
import { accountPage } from "../fixtures/account.ts";
import { normalize } from "../../src/youtube/normalize.ts";
import { YoutubeClient } from "../../src/youtube/client.ts";
import { createServer } from "../../src/server.ts";
import { libraryServer } from "../fixtures/library-server.ts";
import { Paginator } from "../../src/pagination.ts";
import { serve } from "../../src/serve.ts";
import { readTools, type ReadRequest } from "../../src/request.ts";

const channel = "UCfixture000000000000001";

test("channel uploads normalize renderers and lockups with publish labels", () => {
  const page = normalize(channelVideos, "channel_videos");
  expect(page.items).toEqual([
    {
      video_id: "v0000000011",
      title: "Fixture",
      url: "https://www.youtube.com/watch?v=v0000000011",
      // The channel is the requested one; lockup rows here hold views, not a name.
      channel_name: null,
      availability: "available",
      watched_percent: 50,
      duration_seconds: null,
      published_text: "2 days ago",
    },
    {
      video_id: "v0000000012",
      title: "Fixture",
      url: "https://www.youtube.com/watch?v=v0000000012",
      channel_name: null,
      availability: "available",
      watched_percent: null,
      duration_seconds: null,
      published_text: "3 weeks ago",
    },
  ]);
  expect(page.continuation).toBe("fixture-next");
});

test("channel uploads browse the channel's Videos tab", async () => {
  const bodies: Record<string, unknown>[] = [];
  const server = await serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json();
      bodies.push(body);
      return Response.json(
        body.browseId === "SPaccount_advanced"
          ? accountPage("UCaaaaaaaaaaaaaaaaaaaaaa")
          : channelVideos,
      );
    },
  });
  const signal = new AbortController().signal;
  try {
    const session = await YoutubeClient.connect(
      "SAPISID=fixture",
      signal,
      (req) => fetch(new Request(`http://127.0.0.1:${server.port}/`, req)),
    );
    await session.value.page(
      readTools.youtube_get_channel_videos.parse({ channel_id: channel })
        .source,
      signal,
    );
    expect(bodies.at(-1)).toMatchObject({
      browseId: channel,
      params: "EgZ2aWRlb3PyBgQKAjoA",
    });
  } finally {
    server.stop();
  }
});

async function connect() {
  const f = await libraryServer();
  const calls: ReadRequest[] = [];
  const pager = new Paginator(f.sessions);
  const server = createServer((request, signal) => {
    calls.push(request);
    if (!("source" in request)) throw new Error("not a list read");
    return pager.read(request, signal);
  });
  const client = new Client({ name: "channel-videos-test", version: "1" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return {
    calls,
    client,
    async close() {
      await client.close();
      await server.close();
      f.close();
    },
  };
}

test("channel IDs other than UC plus 22 characters are rejected before backend access", async () => {
  const c = await connect();
  try {
    for (const channel_id of [
      "UCshort",
      "@handle",
      `https://www.youtube.com/channel/${channel}`,
      `PL${channel.slice(2)}`,
    ]) {
      const result = await c.client.callTool({
        name: "youtube_get_channel_videos",
        arguments: { channel_id },
      });
      expect(result.isError).toBe(true);
    }
    expect(c.calls).toEqual([]);
  } finally {
    await c.close();
  }
});

test("a channel cursor cannot continue another channel", async () => {
  const c = await connect();
  try {
    const first = await c.client.callTool({
      name: "youtube_get_channel_videos",
      arguments: { channel_id: channel, limit: 1 },
    });
    const cursor = (first.structuredContent as { next_cursor: string })
      .next_cursor;
    expect(typeof cursor).toBe("string");
    const other = await c.client.callTool({
      name: "youtube_get_channel_videos",
      arguments: { channel_id: "UCfixture000000000000002", limit: 1, cursor },
    });
    expect(JSON.stringify(other)).toContain("CURSOR_INVALID");
  } finally {
    await c.close();
  }
});

// Observed live on a channel without uploads: there is no Videos tab, and
// YouTube selects another tab whose endpoint carries different params.
test("a channel without a Videos tab has no uploads", () => {
  const copy = structuredClone(channelVideos) as {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: { tabRenderer: Record<string, unknown> }[];
      };
    };
  };
  const tabs = copy.contents.twoColumnBrowseResultsRenderer.tabs;
  tabs[0]!.tabRenderer.selected = true;
  tabs[0]!.tabRenderer.title = "Playlists";
  tabs[0]!.tabRenderer.content = {
    sectionListRenderer: {
      contents: [
        {
          itemSectionRenderer: {
            contents: [
              {
                gridRenderer: {
                  items: [
                    {
                      lockupViewModel: {
                        contentId: "PLfixture0001",
                        contentType: "LOCKUP_CONTENT_TYPE_PLAYLIST",
                        metadata: {
                          lockupMetadataViewModel: {
                            title: { content: "Fixture" },
                          },
                        },
                      },
                    },
                  ],
                },
              },
            ],
          },
        },
      ],
    },
  };
  tabs.splice(1, 1);
  expect(normalize(copy, "channel_videos")).toEqual({
    items: [],
    continuation: null,
  });
});

test("a selected channel tab without an endpoint cannot be identified", () => {
  const copy = structuredClone(channelVideos) as {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: { tabRenderer: Record<string, unknown> }[];
      };
    };
  };
  delete copy.contents.twoColumnBrowseResultsRenderer.tabs[1]!.tabRenderer
    .endpoint;
  expect(() => normalize(copy, "channel_videos")).toThrow();
});

// Observed live for made-up channel IDs: HTTP 200 with an ERROR alert and no contents.
test("an unknown channel ID reports CHANNEL_UNAVAILABLE", async () => {
  const server = await serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json();
      return Response.json(
        body.browseId === "SPaccount_advanced"
          ? accountPage("UCaaaaaaaaaaaaaaaaaaaaaa")
          : {
              alerts: [
                {
                  alertRenderer: {
                    type: "ERROR",
                    text: { simpleText: "This channel does not exist." },
                  },
                },
              ],
            },
      );
    },
  });
  const signal = new AbortController().signal;
  try {
    const session = await YoutubeClient.connect(
      "SAPISID=fixture",
      signal,
      (req) => fetch(new Request(`http://127.0.0.1:${server.port}/`, req)),
    );
    await expect(
      session.value.page(
        readTools.youtube_get_channel_videos.parse({ channel_id: channel })
          .source,
        signal,
      ),
    ).rejects.toMatchObject({ code: "CHANNEL_UNAVAILABLE" });
  } finally {
    server.stop();
  }
});

// Observed live on the signed-in account's own channel with no uploads
// (2026-11-11): its only tab has no endpoint and offers an upload button.
const ownEmptyChannel = (contents: unknown[]) => ({
  contents: {
    twoColumnBrowseResultsRenderer: {
      tabs: [
        {
          tabRenderer: {
            title: "Home",
            selected: true,
            content: { sectionListRenderer: { contents } },
          },
        },
      ],
    },
  },
});

test("the account's own channel without uploads has no uploads", () => {
  expect(
    normalize(
      ownEmptyChannel([
        {
          channelOwnerEmptyStateRenderer: {
            uploadVideoButton: { buttonRenderer: {} },
          },
        },
        { itemSectionRenderer: { contents: [] } },
      ]),
      "channel_videos",
    ),
  ).toEqual({ items: [], continuation: null });
});

test("an endpoint-less tab without the owner's empty state stays unknown", () => {
  expect(() =>
    normalize(
      ownEmptyChannel([{ itemSectionRenderer: { contents: [] } }]),
      "channel_videos",
    ),
  ).toThrow();
});
