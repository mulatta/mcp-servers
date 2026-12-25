import { expect, test } from "vitest";
import examples from "../../examples/results.json" with { type: "json" };
import { resultSchemas } from "../../src/results.ts";

const { youtube_get_playlist: playlist, youtube_get_watch_history: history } =
  resultSchemas;
const page = examples.youtube_get_liked_videos;
const [video] = page.items;
const [comment] = examples.youtube_get_comments.items;
const channel_id = "UCfixture000000000000001";

test.each([
  ["a comment among videos", playlist, { items: [video, comment] }],
  [
    "a feed field in a playlist",
    playlist,
    { items: [{ ...video, channel_id }] },
  ],
  ["a history entry without its label", history, { items: [video] }],
  [
    "a channel ID as a video ID",
    playlist,
    { items: [{ ...video, video_id: channel_id }] },
  ],
  ["more pages without a cursor", playlist, { has_more: true }],
  ["a cursor without more pages", playlist, { next_cursor: "cursor" }],
])("a result refuses %s", (_, schema, change) => {
  expect(playlist.safeParse(page).success).toBe(true);
  expect(schema.safeParse({ ...page, ...change }).success).toBe(false);
});
