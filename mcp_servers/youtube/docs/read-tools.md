# Read tools

| Tool | Returns | Required input |
| ---------------------------- | ---------------------------------- | -------------- |
| `youtube_list_playlists` | Account playlists | None |
| `youtube_get_playlist` | Playlist contents | `playlist_id` |
| `youtube_get_watch_later` | Watch Later | None |
| `youtube_get_liked_videos` | Liked videos | None |
| `youtube_get_watch_history` | Watch history | None |
| `youtube_list_subscriptions` | Subscribed channels and their bell | None |
| `youtube_get_channel_videos` | A channel's uploads, newest first by default | `channel_id` |
| `youtube_get_playlist_details` | One playlist's title, description, privacy | `playlist_id` |
| `youtube_get_subscription_feed` | Newest videos from subscribed channels | None |

List tools also take an optional `limit` (1 to 100, default 50) and `cursor`. A
playlist ID holds letters, digits, `_` or `-`. A channel ID is `UC` plus 22 such
characters. URLs, handles and unknown arguments are refused before any request.

```json
{ "name": "youtube_get_playlist", "arguments": { "playlist_id": "WL", "limit": 20 } }
```

## Search, sort and filters

**Watch history.** `query` (1 to 200 characters) returns only the entries that
YouTube's own history search finds.

**Channel videos.** Give `sort` or `query`, not both.

- `sort` is `latest` (the default), `popular` or `oldest`. YouTube does the
  sorting. Some channels with few uploads have no sort menu, and `popular` and
  `oldest` then fail with `SORT_UNAVAILABLE`.
- `query` searches the channel's videos, in YouTube's relevance order and without
  playlists. A channel without a search tab, such as a YouTube Music artist
  channel, fails with `UPSTREAM_CHANGED`.

**Playlists and Watch Later.** Four filters narrow the list:

| Input | Keeps videos |
| --- | --- |
| `title_contains` | whose title contains this text, 1 to 200 characters |
| `channel_name_contains` | whose channel name contains this text, 1 to 200 characters |
| `min_duration_seconds` | at least this long, a whole number from 0 |
| `max_duration_seconds` | at most this long, a whole number from 0 |

A video must meet every filter given. The text must appear as one piece. Letter
case, full-width forms and composed characters make no difference, but accents do.
A `null` value never meets a filter on it. A duration filter therefore leaves out
live streams, and a channel filter leaves out videos without a channel name.

## Results

A list tool returns these fields, as `structuredContent` and as the same JSON in a
text block. [examples/results.json](../examples/results.json) has an example for each
list tool.

- `account_id` is the channel ID of the account.
- `items` holds the entries in YouTube's order. Repeats stay in the list, except in
  a channel search, which returns each video once.
- `next_cursor` is `null` at the end of the list. `has_more` says the same as a
  boolean.

| Tool | Item fields |
| ---------------------------- | ---------------------------------------------------------------------------------- |
| `youtube_list_playlists` | `playlist_id`, `title`, `video_count` |
| video lists | `video_id`, `title`, `url`, `channel_name`, `availability`, `watched_percent`, `duration_seconds` |
| `youtube_get_watch_history` | video fields plus `watched_at`, `group_label` |
| `youtube_get_channel_videos` | video fields plus `published_text`; `channel_name` is `null` |
| `youtube_get_subscription_feed` | video fields plus `published_text`, `channel_id`, `is_upcoming` |
| `youtube_list_subscriptions` | `channel_id`, `title`, `handle`, `subscriber_count_text`, `notification` |

An unknown value is `null`. The server never guesses one from display text.

- `availability` is `available`, `private`, `deleted`, `unavailable` or `null`.
- `watched_percent` is the progress shown on the thumbnail, 0 to 100. Without a
  progress bar it is `null`, never `0`.
- `duration_seconds` is `null` when YouTube sends no exact length. Live
  streams have none, and Shorts usually have none.
- `watched_at` is always `null`, because the history has no exact times.
  `group_label` holds YouTube's label, such as `Today`.
- `published_text` is YouTube's relative label, such as `2 days ago`.
- `channel_id` in the subscription feed is `null` for collaborations, which name
  several channels.
- `subscriber_count_text` is the text that YouTube shows.
- `notification` is the bell setting: `all`, `personalized` or `none`.

`youtube_get_playlist_details` returns `account_id`, `playlist_id`, `title`,
`description` and `privacy`, without items or a cursor. `description` is `null`
when the playlist has none. `privacy` is `private`, `unlisted` or `public`, read
from the page header's label. Only the account's own playlists carry that label,
so it is `null` for `WL`, `LL` and playlists saved from other channels.

Private and deleted entries stay in the list, but YouTube may hide some entries
entirely. A channel without regular uploads reads as an empty list. An answer that
the server does not understand is an error, never an empty list.

The subscription feed leaves out YouTube's "Most relevant" and Shorts shelves.
Reading it may clear the "new videos" dot in YouTube.

## Pagination

Use [examples/walk.ts](../examples/walk.ts) with an initialized MCP SDK client:

```ts
for await (const page of walk(client, "youtube_get_watch_later", { limit: 20 })) {
  consume(page.items);
}
```

To read the next page, call the same tool with `next_cursor` and repeat every other
argument. Any difference returns `CURSOR_INVALID`. The same cursor returns the same
page again while it is valid.

Keep reading while `has_more` is `true`, even when `items` is empty. Only
`has_more: false` means that the whole list was read.

- Without a filter, one call makes at most three extra requests to YouTube. The
  first page of `popular` or `oldest` takes one more, to find the sort menu.
- With a filter, the server reads the list itself, because YouTube has no such
  filter. After 15 seconds it starts no new page and returns what it has. A call
  with a cursor still reads at least one page if it needs one.

After `TIMEOUT`, `RATE_LIMITED` or `UPSTREAM_UNAVAILABLE`, repeat the call with the
same cursor. It continues from the same place.

A cursor lasts at most five minutes and only in this process. It can end sooner, because
the server renews its browser session at least every five minutes and then drops all
cursors. The server keeps up to 128 cursors and 16 MiB, and drops the least recently used
first. After `CURSOR_EXPIRED`, discard the partial result and start without a cursor. A
list can change between two pages, because the server takes no snapshot.
