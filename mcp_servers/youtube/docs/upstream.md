# YouTube and YouTube.js behaviour

This page records behaviour that the server depends on and does not control.
Statements about YouTube.js were checked against the installed 18.3.0 and against
its `main` at `ec7ef07` (2026-11-04). Statements about YouTube come from approved
live checks, which printed only key names and constants.

## YouTube.js defects worked around

| Function | Defect | Upstream (`main` `ec7ef07`) | What this server does |
| ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- | ---------------------------------------------------------------------------- |
| `PlaylistManager.delete()` | Builds `deletePlaylistServiceEndpoint` with `sourcePlaylistId`, but `DeletePlaylistEndpoint.buildRequest()` copies it only when a `playlistId` field exists, so the body names no playlist | Same code; no issue or pull request (2026-11-11) | Posts `{ playlistId }` to `playlist/delete` |
| `PlaylistManager.setName()` | Puts the ID under `playlist_id`, which `PlaylistEditEndpoint.buildRequest()` ignores, so the edit names no playlist | Same code; no issue or pull request (2026-11-11) | Posts `ACTION_SET_PLAYLIST_NAME` with `playlistId` to `browse/edit_playlist` |

No write goes through a `PlaylistManager` or `InteractionManager` method. Check both
rows again when YouTube.js changes these files. Open pull request #1284 fixes the same
kind of defect in `addToLibrary()` and `removeFromLibrary()`, which this server does not
use.

## Session and identity

- `Innertube.create()` accepts a cookie header. The server passes
  `retrieve_player: false` and `enable_session_cache: false`, because reads need no
  player and must leave no cache on disk. It also builds the session context locally,
  which avoids requests outside the allowed routes.
- `Session.logged_in` is only `!!cookie`. It does not prove that the user is signed in.
- The server identifies the account from a `/browse` read of `SPaccount_advanced`. It
  takes the one `UC` channel ID in `CopyLink.short_url`, and fails if there is none or
  more than one. YouTube.js issue #783 describes this page.
- `account.getInfo()` is not used, because it does not always return a channel ID.
  Display names, handles, cookie hashes and account-switch tokens are not used either,
  because they can change.
- `Log.setLevel(Log.Level.NONE)` runs before the client exists, because YouTube.js can
  log session data.

The sources are in `node_modules/youtubei.js/dist/src/`: `core/Session.js`,
`core/managers/AccountManager.js`, `utils/HTTPClient.js`, `utils/Log.js` and
`parser/classes/CopyLink.js`.

## Layouts

Library reads use `parse: false` and a normalizer of our own. A YouTube.js upgrade alone
therefore never fixes a changed list. Only the identity read is parsed by YouTube.js. A
layout that the normalizer does not know fails with `UPSTREAM_CHANGED`.

### Continuations

- A `ContinuationItemView` wraps a `continuationCommand`, and `innertubeCommand` can
  hold several commands. The server takes the single browse token and never executes a
  command from an answer.
- A playlist continuation repeats an empty tab in `contents` beside
  `onResponseReceivedActions`. Only the appended items are read.

### Playlists

- An empty playlist shows a `messageRenderer` with "No videos in this playlist yet" or
  "This playlist has no videos."
- A new playlist ID is `PL` plus 11 characters. Older ones are `PL` plus 32.
- The title and description are in `metadata.playlistMetadataRenderer`. An empty
  description has no key.
- The privacy is only a label in the page header: `Private`, `Unlisted` or `Public`.
  The session language is fixed to English, so the labels are stable.
- In the list of playlists, the size is only a badge such as `N videos` or `N lessons`.
  A mix shows `Mix`, and its count is `null`. A saved course is a lockup of type
  `LOCKUP_CONTENT_TYPE_COURSE`.
- Some playable `playlistVideoRenderer` items name no channel. The cause is unknown.
  Finding the channel would take one more request per video.
- The sort menus of playlists and Watch Later change the stored order through
  `playlistEditEndpoint`. No read follows them.

### Watch history

- A search sends `query` with the same `FEhistory` browse, and the answer has the same
  layout.

- Shorts come in two forms. A `shortsLockupViewModel` names no channel. A
  `lockupViewModel` of type `LOCKUP_CONTENT_TYPE_SHORT`, first seen on 2026-12-24, is
  laid out like a video, with its channel. It has a `Shorts` badge and no length.

- An empty history shows the message "This list has no videos."

### Channel videos

- One browse of the `UC` channel ID with the params `EgZ2aWRlb3PyBgQKAjoA` opens the
  Videos tab. The items are `videoRenderer` or video `lockupViewModel`. Their metadata
  holds views and the upload label, but no channel name.
- A channel without uploads has no Videos tab, and YouTube selects another tab. Its
  params differ, so the server reads the channel as empty.
- The account's own channel without uploads shows one tab without an endpoint, which holds
  an upload prompt.
- An unknown `UC` ID gives HTTP 200 with an `ERROR` alert and no contents.

**Sort.** The Videos tab offers `Latest`, `Popular` and `Oldest` in
`richGridRenderer.header.chipBarViewModel`, in one of two forms:

- Each order is a chip whose `tapCommand` holds a continuation.
- The first chip opens a sheet (`showSheetCommand`), and its `listItemViewModel` items
  hold the continuations in `onTap`. This form was seen beside `Members only` and
  `Public` chips.

Some channels with few uploads have no menu. The token exists only on the page, so
`popular` and `oldest` need two requests. The answer has two
`reloadContinuationItemsCommand` actions. The one with the slot
`RELOAD_CONTINUATION_SLOT_HEADER` holds the menu, and the other holds the videos.

**Search.** A browse with the params `EgZzZWFyY2jyBgQKAloA` and a `query` searches the
channel.

- The selected tab is an `expandableTabRenderer`. A channel without a search tab
  selects an ordinary `tabRenderer`. The server treats that as an error, because the
  query was ignored.
- The items are `videoRenderer`, with a few `playlistRenderer`, which are skipped.
- Without a match, a `messageRenderer` starts with the run
  `This channel has no content that matched "`. The next run is the query, so only the
  first run is compared.
- Later pages repeat videos of earlier pages, up to 16 of 30. The server leaves the
  repeats out.

### Subscriptions

- `FEchannels` lists the subscribed channels. `subscriberCountText` holds the handle, and
  `videoCountText` holds the subscriber count.
- An account without subscriptions gets a section list without contents. Its feed holds
  suggested channels instead of videos.
- The bell setting is the state whose `stateId` equals `currentStateId`. The IDs have no
  meaning of their own, so the server reads the icon: `NOTIFICATIONS_ACTIVE`,
  `NOTIFICATIONS_NONE` or `NOTIFICATIONS_OFF`.
- `FEsubscriptions` is the feed. Its first page mixes video lockups with three sections:
  a "Latest" header, "Most relevant" and Shorts. The sections are skipped.
- Feed pages also carry `resetSubscriptionsUnreadDotCommand`, which the server ignores.
- The channel ID of a feed video is in the first metadata row. A collaboration opens a
  dialog instead and has no channel ID.

### Home feed

- `FEwhat_to_watch` is the home page, a grid of video lockups laid out like the
  subscription feed. Shelves about one topic, such as "Top news", are sections and are
  skipped.
- Advertisements, Shorts, live streams and playlists did not appear in the five pages that
  were seen. Playlist types are skipped by the list that YouTube.js keeps of them.
- Advertisements are skipped by name. uBlock Origin finds them as `adSlotRenderer` inside
  a `richItemRenderer`, and YouTube.js ignores three more. An advertisement under another
  name fails with `UPSTREAM_CHANGED`.

### Up next

- A `next` request with only a `videoId` returns the list in
  `twoColumnWatchNextResults.secondaryResults`. A signed-in answer puts the items in one
  `itemSectionRenderer` under a row of filter chips. An answer without an account lists
  them directly.
- The channel name has no link. The channel ID is on the avatar, and a collaboration has a
  stack of avatars instead. On the home page both places held the same ID.
- The upload label is short, such as `3mo ago`. Its `accessibilityLabel` is spelled out
  like the labels of other lists.
- Playlists, courses and a shelf of Shorts (`reelShelfRenderer`) appear between the videos
  and are skipped. The shelf was on 4 of 12 public videos, read without an account.
- An unknown video gives HTTP 200 and an answer without `secondaryResults`.
- Advertisements were not seen here either and are skipped by the same names.
- The older `nextContinuationData` form was not seen. The server follows it and reads the
  answer from `watchNextSecondaryResultsContinuation` or `itemSectionContinuation`. Any other
  answer fails with `UPSTREAM_CHANGED`, so the list never ends early without notice.
- No playback request is sent. The first 50 entries of the watch history were the same right
  after six reads.

### Notifications

- A browse of `FEnotifications_inbox` is the inbox that the website shows. The older route
  `notification/get_notification_menu`, which YouTube.js 18.3.0 uses in
  `getNotifications()`, returns stale lists according to yt-dlp issue #17629. It was not
  tried here.
- Both kinds of page are in `onResponseReceivedEndpoints`. The first is an `openPopupAction`
  with the sections "Important" and "More notifications". Later pages are an
  `appendContinuationItemsAction`. The continuation is an ordinary browse token.
- For an upload, `title` is the channel name and `shortMessage` does not name the channel.
- The links of videos carry a `pp` parameter, which the server removes.
- Only upload notifications were seen, for videos and Shorts. The fields of comment
  notifications come from the code of other clients. The answer of an empty inbox is
  unknown, so it fails with `UPSTREAM_CHANGED`.

### Comments

- Comments come from `next` with a continuation token that names the video and the order.
  The server encodes it with the field numbers of `GetCommentsSectionParams` in YouTube.js
  18.3.0. That saves a read of the whole watch page, which is about 460 kB.
- YouTube.js encodes no token for replies. The server's own token leaves out the channel ID
  and got the same replies as YouTube's own token.
- The items hold only keys. The text, author and counts are in the `commentEntityPayload`
  mutations of `frameworkUpdates`, matched by `commentKey`.
- A page has 20 comments. The replies come as 10, then about 50. Their continuation is
  behind a button.
- A video without comments has a body without `continuationItems`. Turned-off comments, an
  unknown video or comment, and a comment without replies all give an answer without
  `onResponseReceivedEndpoints`.
- Zero likes are a space, and zero replies an empty text.

## Write routes

The server builds the request bodies itself. The routes are the paths of the YouTube.js
18.3.0 endpoint classes. A grant for `browse` does not cover `browse/edit_playlist`,
because the whole path is compared.

| Tool | Route | Body | Confirmation in the answer |
| ---------------------------- | ---------------------------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| create playlist | `playlist/create` | `title`, `privacyStatus`, `videoIds: []`, optional `description` | `playlistId` matching `PL` plus 10–64 characters |
| delete playlist | `playlist/delete` | `playlistId` | none beyond a 2xx answer |
| add, remove videos | `browse/edit_playlist` | `playlistId`, one `ACTION_ADD_VIDEO` / `ACTION_REMOVE_VIDEO_BY_VIDEO_ID` per video | `status: STATUS_SUCCEEDED` |
| update playlist | `browse/edit_playlist` | `ACTION_SET_PLAYLIST_NAME`, `ACTION_SET_PLAYLIST_DESCRIPTION`, `ACTION_SET_PLAYLIST_PRIVACY` (`playlistPrivacy`) | `status: STATUS_SUCCEEDED` |
| move in playlist | `browse/edit_playlist` | `ACTION_MOVE_VIDEO_AFTER` with `setVideoId`, `movedSetVideoIdPredecessor`, or `ACTION_MOVE_VIDEO_BEFORE` with `setVideoId`, `movedSetVideoIdSuccessor` | `status: STATUS_SUCCEEDED` |
| like, remove rating | `like/like`, `like/removelike` | `target: { videoId }` | a `likeStatusEntity` mutation with `LIKE` / `INDIFFERENT` |
| subscribe, unsubscribe | `subscription/subscribe`, `/unsubscribe` | `channelIds`, `params` `EgIIAhgA` / `CgIIAhgA` | `actions[].updateSubscribeButtonAction` with the channel and new state |
| add comment | `comment/create_comment`, or `comment/create_comment_reply` for a reply | `createCommentParams` or `createReplyParams` from the page, `commentText` | `actionResult.status: STATUS_SUCCEEDED` and one `commentEntityPayload` of the account |
| delete comment | `comment/perform_comment_action` | `actions` with the action behind the comment's delete button | a `removeCommentAction` for the comment with `STATUS_SUCCEEDED` |
| notification bell | `notification/modify_channel_preference` | `params` from the channel's bell menu | a `subscriptionNotificationStateEntity.state` of `…_ALL`, `…_OCCASIONAL` (personalized) or `…_OFF` |

- `ACTION_MOVE_VIDEO_BEFORE` and `ACTION_SET_PLAYLIST_PRIVACY` are not in YouTube.js.
  ytmusicapi uses both, and live checks confirmed them. The first is the only way to move
  a video to the top.
- Removal by video ID needs no read before it. It removes every entry of the video.
- A move needs each entry's `setVideoId`. The server reads up to 60 pages to find it and
  to detect a video that is listed twice.
- `InteractionManager` sends a rating as the TV client, with `target` as a string. This
  session is WEB and sends `{ target: { videoId } }`.
- The bell tool posts the params that the channel's own bell menu offers for the wanted
  icon. YouTube.js encodes these params itself.
- A comment token with a comment ID in field 16 opens the list as a link to that comment
  does. The comment comes first, and a reply is found the same way. This spares a search
  through all pages. For a deleted comment the list comes without it.
- Field 3 of the delete action is the ID of the comment. The server sends the action only
  when it holds the requested ID as such a field.
- Repeating the delete of a deleted comment reported no error. The server does not reach
  that point, because it no longer finds the comment.
- Two short test comments needed no attestation value. The answer asked for one afterwards.
- The answers to create, like and subscribe also hold `runAttestationCommand` actions. The
  server never executes them.

## Chromium CDP

The server connects to the browser WebSocket from `/json/version`, then:

1. `Target.getTargets` and `Target.getBrowserContexts` find an open page in the default
   context.
1. `Target.attachToTarget` with `flatten: true` attaches to it.
1. [`Network.getCookies`](https://chromedevtools.github.io/devtools-protocol/tot/Network/#method-getCookies)
   reads the cookies for `https://www.youtube.com/`, HttpOnly cookies included.
1. `Target.detachFromTarget` detaches, and the server closes its connection.

Discovery may return another loopback port than `YOUTUBE_CDP_URL`. If both addresses are
loopback, the server uses the one in `YOUTUBE_CDP_URL`, so that SSH and container port
forwarding work. Any other mismatch is an error. The path must stay under
`/devtools/browser/`.

The server checks again that each cookie applies to YouTube and has not expired. It accepts
a partitioned cookie only with YouTube as its top-level site and without a cross-site
ancestor.
