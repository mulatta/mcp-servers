import { expect, test } from "vitest";
import { upNext } from "../../src/youtube/normalize.ts";
import { YoutubeClient } from "../../src/youtube/client.ts";
import { readTools } from "../../src/request.ts";
import { accountPage } from "../fixtures/account.ts";
import {
  upNextItem,
  watchNext,
  watchPage,
} from "../fixtures/recommendations.ts";

const video_id = "v0000000001";
const appended = (continuationItems: unknown[]) => ({
  onResponseReceivedEndpoints: [
    { appendContinuationItemsAction: { continuationItems } },
  ],
});

test("a suggested video names its channel by the avatar and its full date label", () => {
  expect(upNext(watchPage([upNextItem("v0000000051"), watchNext]))).toEqual({
    items: [
      {
        video_id: "v0000000051",
        title: "Fixture v0000000051",
        channel_name: "Fixture channel",
        availability: "available",
        watched_percent: null,
        duration_seconds: 754,
        published_text: "3 months ago",
        channel_id: "UCfixture000000000000003",
        is_upcoming: false,
      },
    ],
    continuation: "fixture-next",
  });
});

test.each([
  ["Streamed 3d ago", "Streamed 3 days ago", "Streamed 3 days ago"],
  ["12\u00a0min ago", "12 minutes ago", "12 minutes ago"],
  ["2 days ago", "Fixture 2 days ago", "2 days ago"],
  ["3mo ago", "Fixture", "3mo ago"],
])("the date label %j beside %j reads as %j", (content, label, expected) => {
  const published = { text: { content }, accessibilityLabel: label };
  expect(
    upNext(watchPage([upNextItem("v0000000051", { published })])).items,
  ).toMatchObject([{ published_text: expected }]);
});

test("a collaboration has several avatars and no channel ID", () => {
  const image = { avatarStackViewModel: { avatars: [{}, {}] } };
  expect(
    upNext(watchPage([upNextItem("v0000000051", { image })])).items,
  ).toMatchObject([{ video_id: "v0000000051", channel_id: null }]);
});

test("videos may come without a section around them", () => {
  const raw = {
    contents: {
      twoColumnWatchNextResults: {
        secondaryResults: {
          secondaryResults: { results: [upNextItem("v0000000051")] },
        },
      },
    },
  };
  expect(upNext(raw).items).toMatchObject([{ video_id: "v0000000051" }]);
});

test("playlists and courses are left out", () => {
  const items = [
    upNextItem("PLfixture1", { type: "COURSE" }),
    upNextItem("v0000000051"),
    upNextItem("PLfixture2", { type: "PLAYLIST" }),
  ];
  for (const raw of [watchPage(items), appended(items)])
    expect(upNext(raw).items).toMatchObject([{ video_id: "v0000000051" }]);
});

test("the Shorts shelf is left out", () => {
  const shorts = {
    reelShelfRenderer: { items: [{ shortsLockupViewModel: {} }] },
  };
  expect(
    upNext(watchPage([shorts, upNextItem("v0000000051")])).items,
  ).toMatchObject([{ video_id: "v0000000051" }]);
});

test("a video that YouTube does not show has no list", () => {
  const raw = {
    contents: { twoColumnWatchNextResults: { results: {} } },
  };
  expect(() => upNext(raw)).toThrow(
    expect.objectContaining({ code: "VIDEO_UNAVAILABLE" }),
  );
});

test.each([
  ["an empty answer", {}],
  ["an unknown item", watchPage([{ fixtureRenderer: {} }])],
  ["an unknown lockup", watchPage([upNextItem("x", { type: "FIXTURE" })])],
  ["two continuations", watchPage([watchNext, watchNext])],
  ["an unknown action", { onResponseReceivedEndpoints: [{ fixture: {} }] }],
])("%s fails instead of reading as a short list", (_, raw) => {
  expect(() => upNext(raw)).toThrow(
    expect.objectContaining({ code: "UPSTREAM_CHANGED" }),
  );
});

test("up next asks only the next route, with the video and then the token", async () => {
  const requests: unknown[] = [];
  const signal = new AbortController().signal;
  const { value } = await YoutubeClient.connect(
    "SAPISID=fixture",
    signal,
    async (request) => {
      const { context: _, ...body } = await request.json();
      if (body.browseId === "SPaccount_advanced")
        return Response.json(accountPage("UCaaaaaaaaaaaaaaaaaaaaaa"));
      requests.push([new URL(request.url).pathname, body]);
      return Response.json(
        body.continuation
          ? appended([upNextItem("v0000000052")])
          : watchPage([upNextItem("v0000000051"), watchNext]),
      );
    },
  );
  const { source } = readTools.youtube_get_up_next.parse({ video_id });
  const first = await value.page(source, signal);
  const second = await value.page(source, signal, first.continuation!);
  expect(second).toMatchObject({
    items: [{ video_id: "v0000000052" }],
    continuation: null,
  });
  expect(requests).toEqual([
    ["/youtubei/v1/next", { videoId: video_id }],
    ["/youtubei/v1/next", { continuation: "fixture-next" }],
  ]);
});
