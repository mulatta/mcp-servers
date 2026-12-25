import { expect, test } from "vitest";
import playlist from "../fixtures/library/playlist.json" with { type: "json" };
import playlists from "../fixtures/library/playlists.json" with { type: "json" };
import history from "../fixtures/library/history.json" with { type: "json" };
import channels from "../fixtures/library/channels.json" with { type: "json" };
import channelVideos from "../fixtures/library/channel-videos.json" with { type: "json" };
import notifications from "../fixtures/library/notifications.json" with { type: "json" };
import subscriptionFeed from "../fixtures/library/subscription-feed.json" with { type: "json" };
import { resultEnvelope } from "../../src/results.ts";
import { normalize } from "../../src/youtube/normalize.ts";
import { YoutubeClient } from "../../src/youtube/client.ts";
import { commentsPage, requiredArguments } from "../fixtures/comments.ts";
import { home, watch } from "../fixtures/recommendations.ts";
import { accountPage } from "../fixtures/account.ts";
import { toolNames } from "../../src/server.ts";
import { serve } from "../../src/serve.ts";
import { readTools } from "../../src/request.ts";

test("library reads select fixed endpoints and emit account-bound envelopes", async () => {
  const seen: string[] = [];
  const server = await serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const body = await req.json();
      seen.push(body.browseId ?? body.videoId ?? "comments");
      return Response.json(
        body.browseId === "SPaccount_advanced"
          ? accountPage("UCaaaaaaaaaaaaaaaaaaaaaa")
          : body.browseId === "FEplaylist_aggregation"
            ? playlists
            : body.browseId === "FEhistory"
              ? history
              : body.browseId === "FEchannels"
                ? channels
                : body.browseId === "UCfixture000000000000001"
                  ? channelVideos
                  : body.browseId === "FEsubscriptions"
                    ? subscriptionFeed
                    : body.browseId === "FEwhat_to_watch"
                      ? home
                      : body.browseId === "FEnotifications_inbox"
                        ? notifications
                        : body.videoId
                          ? watch
                          : body.continuation
                            ? commentsPage
                            : playlist,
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
    for (const name of toolNames) {
      const page = await session.value.page(
        readTools[name].parse(requiredArguments[name] ?? {}).source,
        signal,
      );
      const result = resultEnvelope(name, session.accountId, page.items, null);
      expect(result.account_id).toBe(session.accountId);
      expect(result.has_more).toBe(false);
      expect(result.items.length).toBeGreaterThan(0);
    }
    expect(seen).toEqual([
      "SPaccount_advanced",
      "FEplaylist_aggregation",
      "VLPLfixture",
      "VLWL",
      "VLLL",
      "FEhistory",
      "FEchannels",
      "UCfixture000000000000001",
      "FEsubscriptions",
      "FEwhat_to_watch",
      "v0000000001",
      "FEnotifications_inbox",
      "comments",
      "comments",
    ]);
  } finally {
    server.stop();
  }
});

const list = (contents: unknown[]) => ({
  contents: { playlistVideoListRenderer: { contents } },
});
const video = (title = "Fixture", playable = true) => ({
  playlistVideoRenderer: {
    videoId: "v0000000001",
    title: { simpleText: title },
    isPlayable: playable,
  },
});

test("captured structural fixtures normalize playlist and video summaries", () => {
  expect(normalize(playlist, "videos").items).toHaveLength(2);
  expect(normalize(playlists, "playlists").items).toEqual([
    { playlist_id: "PLfixture0000000016", title: "Fixture", video_count: null },
    { playlist_id: "PLfixture0000000017", title: "Fixture", video_count: null },
  ]);
  const records = normalize(history, "history");
  expect(records.items).toHaveLength(5);
  for (const item of records.items)
    expect(item).toMatchObject({ group_label: "Fixture" });
  expect(records.continuation).toBe("fixture-next");
});

test("empty, repeated and explicitly unavailable videos retain order", () => {
  expect(normalize(list([]), "videos")).toEqual({
    items: [],
    continuation: null,
  });
  const records = normalize(
    list([
      video(),
      video(),
      video("[Private video]", false),
      video("[Deleted video]", false),
      video("Unknown", false),
    ]),
    "videos",
  ).items;
  expect(records).toHaveLength(5);
  expect(records[0]).toEqual(records[1]);
  expect(records[2]).toMatchObject({
    availability: "private",
    channel_name: null,
  });
  expect(records[3]).toMatchObject({ availability: "deleted" });
  expect(records[4]).toMatchObject({ availability: "unavailable" });
});

test("unknown response or list renderer is not a successful empty result", () => {
  for (const data of [
    {},
    { contents: { unknownRenderer: {} } },
    list([{ newVideoRenderer: {} }]),
  ]) {
    expect(() => normalize(data, "videos")).toThrow();
  }
});

// Observed live on a newly created playlist.
test("an empty playlist reads as an empty list", () => {
  const page = normalize(
    {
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
                          contents: [
                            {
                              messageRenderer: {
                                text: {
                                  runs: [
                                    { text: "No videos in this playlist yet" },
                                  ],
                                },
                              },
                            },
                          ],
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
    },
    "videos",
  );
  expect(page).toEqual({ items: [], continuation: null });
});

const selectedTab = (contents: unknown[]) => ({
  contents: {
    twoColumnBrowseResultsRenderer: {
      tabs: [
        {
          tabRenderer: {
            selected: true,
            content: { sectionListRenderer: { contents } },
          },
        },
      ],
    },
  },
});

// Observed live on an account that had never watched anything (2026-11-11).
test("an empty watch history reads as an empty list", () => {
  const page = normalize(
    selectedTab([
      {
        itemSectionRenderer: {
          contents: [
            {
              messageRenderer: {
                text: { runs: [{ text: "This list has no videos." }] },
              },
            },
          ],
        },
      },
    ]),
    "history",
  );
  expect(page).toEqual({ items: [], continuation: null });
});
