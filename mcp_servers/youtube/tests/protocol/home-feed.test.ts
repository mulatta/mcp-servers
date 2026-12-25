import { expect, test } from "vitest";
import { normalize } from "../../src/youtube/normalize.ts";
import {
  homeItem,
  homeNext,
  homePage,
  shelf,
} from "../fixtures/recommendations.ts";

const read = (contents: unknown[]) =>
  normalize(homePage(contents), "home_feed");
const ids = (contents: unknown[]) =>
  read(contents).items.map((item) => item.video_id);

test("a home video carries the fields of a feed video", () => {
  expect(read([homeItem("v0000000041"), homeNext])).toEqual({
    items: [
      {
        video_id: "v0000000041",
        title: "Fixture v0000000041",
        channel_name: "Fixture channel",
        availability: "available",
        watched_percent: null,
        duration_seconds: 754,
        published_text: "3 hours ago",
        channel_id: "UCfixture000000000000003",
        is_upcoming: false,
      },
    ],
    continuation: "fixture-next",
  });
});

test("topic shelves are left out", () => {
  expect(
    ids([homeItem("v0000000041"), shelf, homeItem("v0000000042")]),
  ).toEqual(["v0000000041", "v0000000042"]);
});

test.each(["PLAYLIST", "ALBUM", "PODCAST", "SHOW", "COURSE"])(
  "a recommended %s is left out",
  (type) => {
    expect(ids([homeItem("PLfixture", type), homeItem("v0000000041")])).toEqual(
      ["v0000000041"],
    );
  },
);

test.each([
  "adSlotRenderer",
  "displayAdRenderer",
  "promotedSparklesWebRenderer",
  "compactPromotedVideoRenderer",
])("an advertisement is left out and the videos stay: %s", (ad) => {
  const item = { richItemRenderer: { content: { [ad]: { fixture: true } } } };
  expect(ids([homeItem("v0000000041"), item, homeItem("v0000000042")])).toEqual(
    ["v0000000041", "v0000000042"],
  );
});

test("later pages append videos and may hold shelves", () => {
  const page = normalize(
    {
      onResponseReceivedActions: [
        {
          appendContinuationItemsAction: {
            continuationItems: [homeItem("v0000000043"), shelf, homeNext],
          },
        },
      ],
    },
    "home_feed",
    { continuation: true },
  );
  expect(page.items).toMatchObject([{ video_id: "v0000000043" }]);
  expect(page.continuation).toBe("fixture-next");
});

test.each([
  ["lockup", homeItem("v0000000041", "FIXTURE")],
  ["renderer", { richItemRenderer: { content: { fixtureRenderer: {} } } }],
])("an unknown %s fails instead of being dropped", (_, item) => {
  expect(() => read([homeItem("v0000000041"), item])).toThrow(
    expect.objectContaining({ code: "UPSTREAM_CHANGED" }),
  );
});
