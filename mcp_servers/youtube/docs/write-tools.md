# Write tools

Set `YOUTUBE_WRITES` to `all`, or to a comma-separated list of `playlist`, `rating`,
`subscription` and `notification`. Unset or empty, the server only reads. It refuses
to start on any other value, `all` beside a group name included. A tool
whose group is off is neither listed nor callable.

| Group | Tool | Input | Destructive |
| -------------- | ----------------------------------- | -------------------------------------------------------------------- | ----------- |
| `playlist` | `youtube_create_playlist` | `title` (1–150), optional `privacy` (`PRIVATE` default, `UNLISTED`, `PUBLIC`), `description` (≤5000) | No |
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

Mixes, uploads lists and liked videos (`LL`) cannot be edited as playlists. Change
likes with the rating tools. There are no tools for dislikes or comments.

## How a write behaves

The server sends a write once and never retries it. A write succeeds only when
YouTube's answer proves the change:

| Tool | Required in the response |
| ------------------------------------ | ----------------------------------------------------------------- |
| create | a new `PL` playlist ID |
| add, remove, update, move | `status: STATUS_SUCCEEDED` |
| like, remove rating | the video's new like status, `LIKE` or `INDIFFERENT` |
| subscribe, unsubscribe | a subscribe-button update for that channel with the new state |
| notification bell | the channel's new notification state |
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

A result names the target and the new state, such as `account_id`, `channel_id` and
`notification`. Each tool's description repeats its own caveats, because some
clients pass only descriptions and error messages to the model.

## Read-after-write delay

YouTube's lists show a confirmed write only after a delay. These delays were
observed:

| Change | Delay |
| ------------------------------------------------------ | ------------ |
| playlist created, renamed or edited (ordinary playlist) | about 0.2–3.5 s |
| Watch Later add, remove or move | about 11–16 s |
| like or rating removed, in liked videos | about 3–6 s |
| subscribe, unsubscribe, bell, in subscriptions | about 6 s |

A newly created playlist may briefly read as `PLAYLIST_UNAVAILABLE`, then as
empty.
