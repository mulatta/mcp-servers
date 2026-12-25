import { expect, test } from "vitest";
import inbox from "../fixtures/library/notifications.json" with { type: "json" };
import { accountPage } from "../fixtures/account.ts";
import { YoutubeClient } from "../../src/youtube/client.ts";
import { notifications } from "../../src/youtube/normalize.ts";

const linked = (url: unknown, target: object = {}, fields: object = {}) => ({
  notificationRenderer: {
    navigationEndpoint: {
      commandMetadata: { webCommandMetadata: { url } },
      ...target,
    },
    ...fields,
  },
});
const appended = (...continuationItems: unknown[]) => ({
  onResponseReceivedEndpoints: [
    { appendContinuationItemsAction: { continuationItems } },
  ],
});
const firstPage = (...sections: unknown[][]) => ({
  onResponseReceivedEndpoints: [
    {
      openPopupAction: {
        popup: {
          multiPageMenuRenderer: {
            sections: sections.map((items) => ({
              multiPageMenuNotificationSectionRenderer: { items },
            })),
          },
        },
      },
    },
  ],
});
const unknownSection = firstPage([linked("/")]);
unknownSection.onResponseReceivedEndpoints[0]!.openPopupAction.popup.multiPageMenuRenderer.sections.push(
  { fixture: {} } as never,
);
const more = {
  continuationItemRenderer: {
    continuationEndpoint: { continuationCommand: { token: "fixture-next" } },
  },
};
const only = (entry: unknown) => notifications(appended(entry)).items[0];

test("the first page reads both sections in YouTube's order", () => {
  expect(notifications(inbox)).toEqual({
    items: [
      {
        title: "Fixture channel",
        message: "Uploaded: First",
        sent_text: "3 hours ago",
        is_read: false,
        video_id: "v0000000031",
        url: "https://www.youtube.com/watch?v=v0000000031",
      },
      {
        title: "Fixture channel",
        message: "Uploaded: Second",
        sent_text: "2 days ago",
        is_read: true,
        video_id: "v0000000032",
        url: "https://www.youtube.com/shorts/v0000000032",
      },
    ],
    continuation: null,
  });
});

test("a later page reads its items and the next continuation", () => {
  const page = notifications(appended(linked("/post/fixture"), more));
  expect(page.items).toHaveLength(1);
  expect(page.continuation).toBe("fixture-next");
});

test("the client pages through the inbox with the browse continuation", async () => {
  const bodies: Record<string, unknown>[] = [];
  const { signal } = new AbortController();
  const { value } = await YoutubeClient.connect(
    "SAPISID=fixture",
    signal,
    async (request) => {
      const { context: _, ...body } = await request.json();
      bodies.push(body);
      return Response.json(
        body.browseId === "SPaccount_advanced"
          ? accountPage("UCaaaaaaaaaaaaaaaaaaaaaa")
          : body.continuation
            ? appended(linked("/post/second"))
            : firstPage([linked("/post/first"), more]),
      );
    },
  );
  const source = { kind: "notifications" } as const;
  const first = await value.page(source, signal);
  const second = await value.page(source, signal, first.continuation!);
  expect([first, second].map((page) => page.items)).toMatchObject([
    [{ url: "https://www.youtube.com/post/first" }],
    [{ url: "https://www.youtube.com/post/second" }],
  ]);
  expect(second.continuation).toBeNull();
  expect(bodies.slice(1)).toEqual([
    { browseId: "FEnotifications_inbox" },
    { continuation: "fixture-next" },
  ]);
});

test("an empty later page ends the inbox", () => {
  expect(notifications(appended())).toEqual({ items: [], continuation: null });
});

test("a malformed video ID is null", () => {
  expect(
    only(linked("/", { watchEndpoint: { videoId: "fixture" } })),
  ).toMatchObject({ video_id: null });
});

test("a notification without a video keeps its link, and unknown values are null", () => {
  expect(only(linked("/post/fixture"))).toEqual({
    title: null,
    message: null,
    sent_text: null,
    is_read: null,
    video_id: null,
    url: "https://www.youtube.com/post/fixture",
  });
});

test("a comment notification names its video", () => {
  expect(
    only(
      linked("/watch?v=v0000000033&lc=fixture", {
        getCommentsFromInboxCommand: { videoId: "v0000000033" },
      }),
    ),
  ).toMatchObject({
    video_id: "v0000000033",
    url: "https://www.youtube.com/watch?v=v0000000033&lc=fixture",
  });
});

test("soft hyphens are left out of the message", () => {
  expect(
    only(linked("/", {}, { shortMessage: { simpleText: "Up\u00adloaded" } })),
  ).toMatchObject({ message: "Uploaded" });
});

test.each([
  "//example.com/",
  "/\\example.com/",
  "https://example.com/",
  "https://www.youtube.com.example.com/",
  "https://www.youtube.com@example.com/",
  "blob:https://www.youtube.com/fixture",
  "",
  "/\t/example.com/",
  undefined,
])("a link that leaves YouTube is dropped: %s", (url) => {
  expect(only(linked(url))).toMatchObject({ url: null });
});

test.each([
  ["no actions", {}],
  ["an empty action list", { onResponseReceivedEndpoints: [] }],
  ["a first page without sections", firstPage()],
  ["a first page without items", firstPage([])],
  ["an unknown action", { onResponseReceivedEndpoints: [{ fixture: {} }] }],
  ["an unknown entry", appended({ fixture: {} })],
  ["an unknown section", unknownSection],
  ["two continuations", appended(more, more)],
])("%s is refused", (_, raw) => {
  expect(() => notifications(raw)).toThrow(
    expect.objectContaining({ code: "UPSTREAM_CHANGED" }),
  );
});
