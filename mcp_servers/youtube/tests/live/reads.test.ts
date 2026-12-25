import { afterAll, beforeAll, describe, expect, test } from "vitest";
import {
  all,
  connect,
  ids,
  items,
  publicChannels,
  reads,
  sameOrder,
  timeout,
  verifyAccount,
  type Live,
} from "./live.ts";

describe.skipIf(!reads)("live reads", () => {
  let live: Live;
  let account: string;
  beforeAll(async () => {
    live = await connect();
    await verifyAccount(live);
  }, timeout);
  afterAll(() => live?.close());

  test(
    "every list tool returns at most five items for one account",
    async () => {
      const playlists = await live.ok("youtube_list_playlists", { limit: 5 });
      account = playlists.account_id as string;
      const playlist =
        items(playlists).find((item) => item.playlist_id)?.playlist_id ?? "WL";
      const subscriptions = await live.ok("youtube_list_subscriptions", {
        limit: 5,
      });
      const channel = items(subscriptions)[0]?.channel_id ?? account;
      for (const [name, args] of [
        ["youtube_get_playlist", { playlist_id: playlist }],
        ["youtube_get_watch_later", {}],
        ["youtube_get_liked_videos", {}],
        ["youtube_get_watch_history", {}],
        ["youtube_get_channel_videos", { channel_id: channel }],
        ["youtube_get_subscription_feed", {}],
        ["youtube_get_home_feed", {}],
        ["youtube_get_up_next", { video_id: "dQw4w9WgXcQ" }],
        ["youtube_get_notifications", {}],
      ] as const) {
        const result = await live.ok(name, { ...args, limit: 5 });
        expect({ name, sameAccount: result.account_id === account }).toEqual({
          name,
          sameAccount: true,
        });
        expect({ name, withinLimit: items(result).length <= 5 }).toEqual({
          name,
          withinLimit: true,
        });
      }
    },
    timeout,
  );

  test(
    "a public channel's uploads carry durations and publish labels",
    async () => {
      const uploads = items(
        await live.ok("youtube_get_channel_videos", {
          channel_id: publicChannels[0],
          limit: 20,
        }),
      );
      expect(uploads.length > 0).toBe(true);
      expect(
        uploads.filter((item) => typeof item.duration_seconds === "number")
          .length > 0,
      ).toBe(true);
      expect(uploads.filter((item) => item.published_text).length > 0).toBe(
        true,
      );
    },
    timeout,
  );

  test(
    "a history search finds a common word and not a made-up one",
    async () => {
      const found = await live.ok("youtube_get_watch_history", {
        query: "the",
        limit: 5,
      });
      expect(items(found).length > 0).toBe(true);
      const none = await live.ok("youtube_get_watch_history", {
        query: "zqxjkvwpyhgfzqxjkvwpyhgf",
      });
      expect(items(none).length).toBe(0);
      expect(none.has_more).toBe(false);
    },
    timeout,
  );

  test(
    "a channel search finds a common word, pages on, and finds no made-up one",
    async () => {
      const search = {
        channel_id: publicChannels[0],
        query: "google",
        limit: 50,
      };
      const first = await live.ok("youtube_get_channel_videos", search);
      expect(items(first).length > 0).toBe(true);
      expect(first.has_more).toBe(true);
      const second = await live.ok("youtube_get_channel_videos", {
        ...search,
        cursor: first.next_cursor,
      });
      const seen = new Set(ids(items(first)));
      expect(ids(items(second)).some((id) => !seen.has(id))).toBe(true);
      const none = await live.ok("youtube_get_channel_videos", {
        ...search,
        query: "zqxjkvwpyhgfzqxjkvwpyhgf",
      });
      expect(items(none).length).toBe(0);
      expect(none.has_more).toBe(false);
    },
    timeout,
  );

  test(
    "a channel sort gives the oldest and the most popular uploads",
    async () => {
      const read = (args: Record<string, unknown>) =>
        live.ok("youtube_get_channel_videos", {
          channel_id: publicChannels[0],
          limit: 30,
          ...args,
        });
      const latest = new Set(ids(items(await read({}))));
      const oldest = ids(items(await read({ sort: "oldest" })));
      expect(oldest.length > 0).toBe(true);
      expect(oldest.some((id) => latest.has(id))).toBe(false);
      const first = await read({ sort: "popular" });
      expect(items(first).length > 0).toBe(true);
      expect(first.has_more).toBe(true);
      const second = await read({
        sort: "popular",
        cursor: first.next_cursor,
      });
      expect(items(second).length > 0).toBe(true);
      const seen = new Set(ids(items(first)));
      expect(ids(items(second)).some((id) => seen.has(id))).toBe(false);
    },
    timeout,
  );

  test(
    "a filtered read equals the same filter over an unfiltered read",
    async () => {
      const tool = "youtube_get_watch_later";
      const whole = await all(live, tool, {}, 60);
      const filtered = await all(
        live,
        tool,
        {
          title_contains: "a",
          min_duration_seconds: 60,
          max_duration_seconds: 1200,
        },
        60,
      );
      expect(whole.complete && filtered.complete).toBe(true);
      const expected = whole.items.filter(
        ({ title, duration_seconds: length }) =>
          typeof title === "string" &&
          /a/i.test(title.normalize("NFKC")) &&
          typeof length === "number" &&
          length >= 60 &&
          length <= 1200,
      );
      expect(expected.length > 0).toBe(true);
      expect(sameOrder(ids(filtered.items), ids(expected))).toBe(true);
    },
    timeout,
  );

  test(
    "playlist details read the title of a listed playlist",
    async () => {
      const details = await live.ok("youtube_get_playlist_details", {
        playlist_id: "WL",
      });
      expect(details.account_id === account).toBe(true);
      expect(typeof details.title === "string").toBe(true);
    },
    timeout,
  );

  test(
    "a made-up channel ID is reported as unavailable",
    async () => {
      const result = await live.call("youtube_get_channel_videos", {
        channel_id: "UCaaaaaaaaaaaaaaaaaaaaaa",
      });
      expect(live.code(result)).toBe("CHANNEL_UNAVAILABLE");
    },
    timeout,
  );
});
