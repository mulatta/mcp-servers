import { expect, test } from "vitest";
import { accountPage } from "../fixtures/account.ts";
import {
  appended,
  commentId,
  commentsPage,
  entity,
  firstPage,
  more,
  moreButton,
  reply,
  thread,
} from "../fixtures/comments.ts";
import { readTools } from "../../src/request.ts";
import { YoutubeClient } from "../../src/youtube/client.ts";
import { comments } from "../../src/youtube/normalize.ts";
import {
  commentOrReplyId,
  commentsBody,
  linkedCommentBody,
} from "../../src/youtube/source.ts";

const video_id = "v0000000001";

test("a comment carries its text, author and counts", () => {
  expect(comments(commentsPage)).toEqual({
    items: [
      {
        comment_id: commentId,
        author_name: "@fixture",
        author_channel_id: "UCfixture000000000000002",
        is_channel_owner: false,
        is_mine: false,
        is_pinned: false,
        text: `Fixture text ${commentId}`,
        published_text: "2 days ago",
        like_count_text: "1.2K",
        reply_count_text: "3",
      },
    ],
    continuation: null,
  });
});

test("comments keep the page's order, not the order of their data", () => {
  const page = comments(
    firstPage(
      [thread("UgaFixture01"), thread("UgbFixture01"), more("fixture-next")],
      [entity("UgbFixture01"), entity("UgaFixture01")],
    ),
  );
  expect(page.items).toMatchObject([
    { comment_id: "UgaFixture01" },
    { comment_id: "UgbFixture01" },
  ]);
  expect(page.continuation).toBe("fixture-next");
});

test("pinned, owner and own comments are marked, and blank counts are zero", () => {
  expect(
    comments(
      firstPage(
        [thread("UgaFixture01", { pinnedText: "Pinned by @fixture" })],
        [
          entity("UgaFixture01", {
            author: { isCreator: true, isCurrentUser: true },
            toolbar: { likeCountNotliked: " ", replyCount: "" },
          }),
        ],
      ),
    ).items,
  ).toMatchObject([
    {
      is_pinned: true,
      is_channel_owner: true,
      is_mine: true,
      like_count_text: "0",
      reply_count_text: "0",
    },
  ]);
});

test("a comment ID that the comment tools would refuse reads as null", () => {
  const odd = "UgaFixture01.short";
  const { items } = comments(firstPage([thread(odd)], [entity(odd)]));
  expect(items).toMatchObject([
    { comment_id: null, text: `Fixture text ${odd}` },
  ]);
});

test("replies continue behind a button", () => {
  const page = comments(
    appended(
      [reply("UgaFixture01.bFixture01"), moreButton("fixture-next")],
      [entity("UgaFixture01.bFixture01")],
    ),
  );
  expect(page.items).toMatchObject([{ comment_id: "UgaFixture01.bFixture01" }]);
  expect(page.continuation).toBe("fixture-next");
});

test("a later page may hold a filter entry, which is skipped", () => {
  expect(
    comments(
      appended(
        [thread("UgaFixture01"), { commentFilterContextViewModel: {} }],
        [entity("UgaFixture01")],
      ),
    ).items,
  ).toHaveLength(1);
});

test("a video without comments is an empty list", () => {
  expect(comments(firstPage(undefined))).toEqual({
    items: [],
    continuation: null,
  });
});

test("an answer without endpoints is COMMENTS_UNAVAILABLE", () => {
  expect(() => comments({ responseContext: {} })).toThrow(
    expect.objectContaining({ code: "COMMENTS_UNAVAILABLE" }),
  );
});

const otherData = [
  { payload: { engagementToolbarSurfaceEntityPayload: { key: "fixture" } } },
];
test.each([
  ["an unknown entry", [{ fixture: {} }]],
  ["a second continuation", [thread("UgaFixture01"), more("a"), more("b")]],
])("%s is refused beside data of other kinds", (_, items) => {
  expect(() =>
    comments(firstPage(items, [entity("UgaFixture01"), ...otherData])),
  ).toThrow(expect.objectContaining({ code: "UPSTREAM_CHANGED" }));
});

test.each([
  ["a comment without its data", firstPage([thread("UgaFixture01")])],
  ["an unknown entry", firstPage([{ fixture: {} }])],
  ["an unknown action", { onResponseReceivedEndpoints: [{ fixture: {} }] }],
  ["an empty action list", { onResponseReceivedEndpoints: [] }],
  ["two continuations", appended([more("a"), more("b")])],
  [
    "a continuation of another kind",
    appended([
      {
        continuationItemRenderer: {
          continuationEndpoint: {
            continuationCommand: {
              token: "a",
              request: "CONTINUATION_REQUEST_TYPE_BROWSE",
            },
          },
        },
      },
    ]),
  ],
])("%s is refused", (_, raw) => {
  expect(() => comments(raw)).toThrow(
    expect.objectContaining({ code: "UPSTREAM_CHANGED" }),
  );
});

const token = (body: { continuation: string }) =>
  Buffer.from(decodeURIComponent(body.continuation), "base64").toString(
    "latin1",
  );

test("the first request names the video, the order and the comment", () => {
  const top = readTools.youtube_get_comments.parse({ video_id });
  const newest = readTools.youtube_get_comments.parse({
    video_id,
    sort: "newest",
  });
  const replies = readTools.youtube_get_comment_replies.parse({
    video_id,
    comment_id: commentId,
  });
  expect(token(commentsBody(top.source))).toBe(
    `\x12\r\x12\x0b${video_id}\x18\x062%"\x11"\x0b${video_id}0\x00x\x02B\x10comments-section`,
  );
  expect(token(commentsBody(newest.source))).toContain(
    `${video_id}0\x01x\x02B\x10`,
  );
  expect(token(commentsBody(replies.source))).toContain(
    `\x1a2\x12\x1b${commentId}"\x02\x08\x002\x0b${video_id}@\x01H\nB0comment-replies-item-${commentId}`,
  );
  const linked = linkedCommentBody(
    top.source.video_id,
    commentOrReplyId.parse(commentId),
  );
  expect(token(linked)).toContain(
    `${video_id}0\x00x\x02\x82\x01\x1b${commentId}B\x10`,
  );
});

test("comments are read from /next only, page by page", async () => {
  const requests: [string, unknown][] = [];
  const { signal } = new AbortController();
  const { value } = await YoutubeClient.connect(
    "SAPISID=fixture",
    signal,
    async (request) => {
      const { continuation } = await request.json();
      requests.push([new URL(request.url).pathname, continuation]);
      return Response.json(
        continuation === undefined
          ? accountPage("UCaaaaaaaaaaaaaaaaaaaaaa")
          : continuation === "fixture-next"
            ? appended([thread("UgbFixture01")], [entity("UgbFixture01")])
            : firstPage(
                [thread("UgaFixture01"), more("fixture-next")],
                [entity("UgaFixture01")],
              ),
      );
    },
  );
  const { source } = readTools.youtube_get_comments.parse({ video_id });
  const first = await value.page(source, signal);
  const second = await value.page(source, signal, first.continuation!);
  expect([...first.items, ...second.items]).toMatchObject([
    { comment_id: "UgaFixture01" },
    { comment_id: "UgbFixture01" },
  ]);
  expect(requests.slice(1)).toEqual([
    ["/youtubei/v1/next", commentsBody(source).continuation],
    ["/youtubei/v1/next", "fixture-next"],
  ]);
});
