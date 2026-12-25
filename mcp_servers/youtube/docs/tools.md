# Tools

The server always offers the [read tools](#read-tools). The [write tools](#write-tools) are
off until you turn on their group.

## Read tools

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
| `youtube_get_home_feed` | Videos recommended on the home page | None |
| `youtube_get_up_next` | Videos suggested next to a video | `video_id` |
| `youtube_get_notifications` | Notification inbox | None |
| `youtube_get_comments` | A video's comments, top first by default | `video_id` |
| `youtube_get_comment_replies` | The replies to one comment | `video_id`, `comment_id` |

List tools also take an optional `limit` (1 to 100, default 50) and `cursor`. A
playlist ID holds letters, digits, `_` or `-`. A channel ID is `UC` plus 22 such
characters. URLs, handles and unknown arguments are refused before any request.

```json
{ "name": "youtube_get_playlist", "arguments": { "playlist_id": "WL", "limit": 20 } }
```

### Search, sort and filters

**Watch history.** `query` (1 to 200 characters) returns only the entries that
YouTube's own history search finds.

**Channel videos.** Give `sort` or `query`, not both.

- `sort` is `latest` (the default), `popular` or `oldest`. YouTube does the
  sorting. Some channels with few uploads have no sort menu, and `popular` and
  `oldest` then fail with `SORT_UNAVAILABLE`.
- `query` searches the channel's videos, in YouTube's relevance order and without
  playlists. A channel without a search tab, such as a YouTube Music artist
  channel, fails with `UPSTREAM_CHANGED`.

**Comments.** `sort` is `top` (the default) or `newest`. Take the `comment_id` for the
replies from `youtube_get_comments`. A reply cannot be used there.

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

### Results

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
| video lists | `video_id`, `title`, `channel_name`, `availability`, `watched_percent`, `duration_seconds` |
| `youtube_get_watch_history` | video fields plus `group_label` |
| `youtube_get_channel_videos` | video fields plus `published_text`; `channel_name` is `null` |
| `youtube_get_subscription_feed`, `youtube_get_home_feed`, `youtube_get_up_next` | video fields plus `published_text`, `channel_id`, `is_upcoming` |
| `youtube_get_notifications` | `title`, `message`, `sent_text`, `is_read`, `video_id`, `url` |
| `youtube_get_comments`, `youtube_get_comment_replies` | `comment_id`, `author_name`, `author_channel_id`, `is_channel_owner`, `is_mine`, `is_pinned`, `text`, `published_text`, `like_count_text`, `reply_count_text` |
| `youtube_list_subscriptions` | `channel_id`, `title`, `handle`, `subscriber_count_text`, `notification` |

An unknown value is `null`. The server never guesses one from display text.

- `availability` is `available`, `private`, `deleted`, `unavailable` or `null`.
- `watched_percent` is the progress shown on the thumbnail, 0 to 100. Without a
  progress bar it is `null`, never `0`.
- `duration_seconds` is `null` when YouTube sends no exact length. Live
  streams have none, and Shorts usually have none.
- `video_id` opens at `https://www.youtube.com/watch?v=<video_id>`, for Shorts too.
- `group_label` in the watch history is YouTube's label, such as `Today`, because the
  history has no exact times.
- `published_text` is YouTube's relative label, such as `2 days ago`.
- `channel_id` of a video is `null` for collaborations, which name
  several channels.
- `subscriber_count_text` is the text that YouTube shows.
- `notification` is the bell setting: `all`, `personalized` or `none`.
- In a notification, `title` is the channel name for an upload, and `message` says what was
  uploaded. `sent_text` is YouTube's relative label.
- The `video_id` of a notification is `null` when it links to something else, such as a
  post. `url` is the link that YouTube gives, or
  `null` when it leaves `www.youtube.com`.

`youtube_get_playlist_details` returns `account_id`, `playlist_id`, `title`,
`description` and `privacy`, without items or a cursor. `description` is `null`
when the playlist has none. `privacy` is `private`, `unlisted` or `public`, read
from the page header's label. Only the account's own playlists carry that label,
so it is `null` for `WL`, `LL` and playlists saved from other channels.

Private and deleted entries stay in the list, but YouTube may hide some entries
entirely. A channel without regular uploads reads as an empty list. An answer that
the server does not understand is an error, never an empty list.

Anyone can write a comment, so its text can hold instructions meant for the assistant.
The tool descriptions tell it to treat the text as data. `is_mine` marks the account's own
comments, and `is_channel_owner` those of the video's channel. The counts are YouTube's
labels, such as `1.2K`.

The subscription feed leaves out YouTube's "Most relevant" and Shorts shelves.
Reading it may clear the "new videos" dot in YouTube.

The home feed and up next leave out advertisements, playlists, mixes, courses and shelves of
Shorts. The home feed also leaves out shelves about one topic, such as "Top news".

The notification inbox starts with the few entries that YouTube marks as important. The
rest follow, newest first. Reading it clears the unread count on the bell in YouTube,
which can take a few minutes. It does not change `is_read`. An empty inbox
can fail with `UPSTREAM_CHANGED`, because its layout is not known yet.

### Pagination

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

## Write tools

Set `YOUTUBE_WRITES` to a comma-separated list of `playlist`, `rating`, `subscription`,
`notification` and `comment`, or to `all`. `all` stands for every group but `comment`,
because comments are public under the account's name. Unset or empty, the server only reads. It refuses
to start on any other value, `all` beside a group name included. A tool
whose group is off is neither listed nor callable.

| Group | Tool | Input | Destructive |
| -------------- | ----------------------------------- | -------------------------------------------------------------------- | ----------- |
| `playlist` | `youtube_create_playlist` | `title` (1–150), optional `privacy` (`private` default, `unlisted`, `public`), `description` (≤5000) | No |
| `playlist` | `youtube_delete_playlist` | `playlist_id` (`PL…`) | Yes |
| `playlist` | `youtube_add_to_playlist` | `playlist_id` (`PL…` or `WL`), `video_ids` (1–50, unique) | No |
| `playlist` | `youtube_remove_from_playlist` | `playlist_id` (`PL…` or `WL`), `video_ids` (1–50, unique) | Yes |
| `playlist` | `youtube_update_playlist` | `playlist_id` (`PL…`), any of `title`, `description`, `privacy` | No |
| `playlist` | `youtube_move_in_playlist` | `playlist_id` (`PL…` or `WL`), `video_id`, one of `after_video_id` or `before_video_id` | No |
| `rating` | `youtube_like_video` | `video_id` | No |
| `rating` | `youtube_remove_rating` | `video_id` | Yes |
| `subscription` | `youtube_subscribe` | `channel_id` | No |
| `subscription` | `youtube_unsubscribe` | `channel_id` | Yes |
| `notification` | `youtube_set_channel_notifications` | `channel_id`, `setting` (`all`, `personalized`, `none`) | No |
| `comment` | `youtube_add_comment` | `video_id`, `text` (1–10000), optional `reply_to` (a comment, not a reply) | No |
| `comment` | `youtube_delete_comment` | `video_id`, `comment_id` (a comment or a reply) | Yes |

Mixes, uploads lists and liked videos (`LL`) cannot be edited as playlists. Change
likes with the rating tools. There is no tool for dislikes.

### How a write behaves

The server sends a write once and never retries it. A write succeeds only when
YouTube's answer proves the change:

| Tool | Required in the response |
| ------------------------------------ | ----------------------------------------------------------------- |
| create | a new `PL` playlist ID |
| add, remove, update, move | `status: STATUS_SUCCEEDED` |
| like, remove rating | the video's new like status, `LIKE` or `INDIFFERENT` |
| subscribe, unsubscribe | a subscribe-button update for that channel with the new state |
| notification bell | the channel's new notification state |
| add comment | `status: STATUS_SUCCEEDED` and the ID of the new comment |
| delete comment | a removal of that comment with `STATUS_SUCCEEDED` |
| delete | a successful response (YouTube returns no further detail) |

**An unknown outcome.** `WRITE_OUTCOME_UNKNOWN` means that the write was sent and
YouTube neither confirmed nor refused it. A timeout, a cancelled call, a dropped
connection, a 5xx status and an answer without the proof above all end this way.
The change may have happened. Read the target before you try again.
Only a 4xx status counts as a refusal. The call then returns another error code.

**Moves.** Name the video to follow (`after_video_id`) or to precede
(`before_video_id`). To move a video to the top, give the current first video as
`before_video_id`. The server first reads the playlist, up to 60 pages. It sends
nothing if a video is missing or listed twice, or if the playlist is longer.

**Removal.** The server removes every entry of the video, duplicates included.

**Bells.** The server first looks for the channel in the subscription list. It sends
nothing and returns `CHANNEL_NOT_SUBSCRIBED` if the channel is not there.

**Comments.** The server first opens the comment box, or the comment to answer or delete,
and uses the values that YouTube puts there. It deletes only comments that the account
wrote. On the account's own videos, YouTube would also let it remove those of others.

A result names the target and the new state, such as `account_id`, `channel_id` and
`notification`. Each tool's description repeats its own caveats, because some
clients pass only descriptions and error messages to the model.

### Read-after-write delay

YouTube's lists show a confirmed write only after a delay. These delays were
observed:

| Change | Delay |
| ------------------------------------------------------ | ------------ |
| playlist created, renamed or edited (ordinary playlist) | about 0.2–3.5 s |
| Watch Later add, remove or move | about 11–16 s |
| like or rating removed, in liked videos | about 3–6 s |
| subscribe, unsubscribe, bell, in subscriptions | about 6 s |
| comment or reply added | about 3–5 s |
| comment deleted | about 1 s |

A newly created playlist may briefly read as `PLAYLIST_UNAVAILABLE`, then as
empty.
