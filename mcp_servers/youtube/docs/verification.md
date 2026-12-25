# Verification record

This page says what has been checked against live YouTube, when, and what has
not. All checks ran with the account owner's approval. They print only counts,
flags, timings and error codes. No ID, title, cookie, token or response body is
kept here. Older runs are in the Git history of this file.

A passing check shows that one account's responses matched on that day. YouTube
can change them, and the server refuses shapes it does not know.

## Results per tool

Each read tool last answered on Node.js. Many of the read cases below, and all writes but
comments, ran only on Bun, before the server moved to Node.js on 2026-12-24.

| Tool | Checked live | Last run |
| --- | --- | --- |
| `youtube_list_playlists` | five items; all pages | 2026-12-25 |
| `youtube_get_playlist` | five items; an empty playlist | 2026-12-25 |
| `youtube_get_watch_later` | all 22 pages; filters equal a scan of the full list | 2026-12-25 |
| `youtube_get_liked_videos` | five items; 30 pages | 2026-12-25 |
| `youtube_get_watch_history` | six pages, Shorts included; `query` | 2026-12-25 |
| `youtube_list_subscriptions` | five items; all pages; all three bell settings | 2026-12-25 |
| `youtube_get_playlist_details` | own playlists with each privacy, Watch Later, liked videos, a deleted playlist | 2026-12-25 |
| `youtube_get_subscription_feed` | three pages; collaborations and upcoming videos | 2026-12-25 |
| `youtube_get_home_feed` | three pages | 2026-12-25 |
| `youtube_get_up_next` | two pages for each of three videos; an unknown video | 2026-12-25 |
| `youtube_get_notifications` | two pages of 20; uploads of videos and Shorts | 2026-12-25 |
| `youtube_get_channel_videos` | `sort`, `query`; an unknown channel; a channel without uploads | 2026-12-25 |
| `youtube_get_comments` | newest first on one video, on the test account | 2026-12-25 |
| `youtube_get_comment_replies` | one reply, on the test account | 2026-12-25 |
| `youtube_create_playlist` | private; unlisted with a description | 2026-11-11 |
| `youtube_delete_playlist` | gone from the list | 2026-11-11 |
| `youtube_add_to_playlist` | 1, 2 and 50 videos; Watch Later; a duplicate | 2026-11-11 |
| `youtube_remove_from_playlist` | 1 and 50 videos, duplicates included; Watch Later | 2026-11-11 |
| `youtube_update_playlist` | title, description and each privacy | 2026-11-11 |
| `youtube_move_in_playlist` | after, before and to the top; Watch Later; missing and duplicate videos refused | 2026-11-11 |
| `youtube_like_video` | on a video without a like; repeated | 2026-11-11 |
| `youtube_remove_rating` | the same video; repeated | 2026-11-11 |
| `youtube_subscribe` | a channel that was not followed | 2026-11-11 |
| `youtube_unsubscribe` | the same channel | 2026-11-11 |
| `youtube_set_channel_notifications` | all three settings; an unfollowed channel refused | 2026-11-11 |
| `youtube_add_comment` | a comment with Korean, an emoji, markup and a line break; a reply | 2026-12-25 |
| `youtube_delete_comment` | own comment and reply; a comment already deleted | 2026-12-25 |

The last run is the last time that the tool answered live. Some of the listed
cases are from earlier runs.

Reads and playlist writes also ran over HTTP, on Bun. `WRITE_OUTCOME_UNKNOWN` was
reproduced by dropping or delaying YouTube's answer to a create and an add. Both
changes had been applied.

## Not checked live

- Writes other than comments, and the HTTP transport, on Node.js.
- Comments with links, many comments in a short time, and comments on videos of others.
- Deleting a comment of another account on an own video. Only a protocol test covers it.
- Comments and replies of more than one page through a signed-in session.
- Comment, post and live notifications, an empty notification inbox, and whether the
  inbox matches the bell on the website.
- Advertisements, Shorts and live streams on the home page, and whether a read of up next
  reaches the watch history later.
- Filters on `youtube_get_playlist`. They ran only on Watch Later.
- Creating a playlist as public in one call.
- `PLAYLIST_TOO_LONG`, and removing a dislike.
- 5xx answers from YouTube, and refusals of a write by YouTube.
- A filtered read long enough to reach the 15 second limit.
- A reverse proxy in front of HTTP.
- More than the two accounts used here: the owner's account, and a test account
  that starts empty.

Protocol tests cover these failure paths with hand-made answers.

## Reads: 2026-12-25

The smoke check passed for the nine read tools of that day, and so did the eight tests in
`tests/live/reads.test.ts`. Times are one sample each, measured by the client.

| Call | Result | Upstream requests | Time |
| --- | --- | --- | --- |
| history `query`, a common word | 20 items, complete | 1 | 1.3 s |
| history `query`, no match | 0 items, complete | 1 | 0.6 s |
| channel `latest` | 30 items | 1 | 0.3 s |
| channel `popular`, first page | 30 items, 6 also in `latest` | 2 | 0.6 s |
| channel `popular`, second page | 30 items, none repeated | 1 | 0.3 s |
| channel `oldest`, first page | 30 items, none in `latest` | 2 | 0.7 s |
| channel `query` | 30 items | 2 | 1.2 s |
| channel `query`, no match | 0 items, complete | 1 | 0.3 s |

`popular` and `oldest` each ran on 40 subscribed channels. 37 returned a video, 2
were empty, and 1 returned `SORT_UNAVAILABLE`.

For two channel searches, YouTube sent 208 and 209 videos, of which 186 and 187
were distinct. The server returned the first 180 distinct videos of each, in
YouTube's order.

Watch Later held 2185 videos. An unfiltered read took 22 calls and 23 upstream
requests. Each filtered read was compared with the same filter over the
unfiltered items:

| Filter | Items | Expected | Calls | Slowest call |
| --- | --- | --- | --- | --- |
| title contains one letter | 765 | 765, same order | 8 | 2.0 s |
| 20 to 30 minutes | 183 | 183, same order | 2 | 6.5 s |
| title without a match | 0 | 0 | 1 | 10.3 s |

The debug logs held none of the query or filter text.

Two notification reads of 20 took 0.7 s and 0.2 s, with one inbox request each. The 40
links were distinct. The unread count had not changed right after the first read, and was 0 a
few minutes later. The debug log held no title, message or video ID.

Three pages of the home feed held 72 videos without a repeat, in 0.2 to 0.9 s each. Up next
gave 19 videos on each of six pages, without a repeat within a video, in 0.7 to 1.4 s each.
Without an account, three pages for each of 12 public videos held 688 videos without a
repeat.

Comments were read without an account, by the server's request bodies and parser alone.
The first 100 top comments, 100 newest comments and 250 replies held no repeat and no
missing field. A video with comments turned off and an unknown video both gave
`COMMENTS_UNAVAILABLE`.

## Writes on the test account: 2026-11-11

26 tests passed in about 172 s. The run cleared the account, read every list
empty, used every write tool, read each change back, and cleared the account
again. Earlier runs had shown behaviour that the tests now allow for:

- The library lists Watch Later and liked videos as playlists once they have held
  a video, even after they are emptied. Only `PL` playlists can be deleted.
- Watch Later puts each added batch on top, in the batch's own order.
- The details of a new playlist read as unavailable for a few seconds.
- Subscribing again within a second of the first call returned
  `WRITE_OUTCOME_UNKNOWN` in three runs in a row. The same calls outside the suite
  were confirmed. YouTube's answer was not recorded.
  A repeat is confirmed once the subscription list shows the channel.
- In one early run, removed entries and a removed like were back at the end. The
  removals had been confirmed, and reads had shown them gone. Later runs did not
  repeat this. Each clear now checks again after 20 seconds.
