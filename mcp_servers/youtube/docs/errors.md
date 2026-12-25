# Errors

A failure returns `isError: true` and a text block with the JSON `{ "code", "message" }`.
Raw errors from YouTube are never returned. After 30 seconds a call returns
`TIMEOUT`, but a write that was already sent returns `WRITE_OUTCOME_UNKNOWN`.

| Code | Meaning and what to do |
| ------------------------- | ---------------------------------------------------------------------------- |
| `BROWSER_UNAVAILABLE` | CDP is unreachable or has no default-context page. Check the browser. |
| `AUTH_REQUIRED` | Not signed in, or YouTube refused the session. Sign in in the browser. |
| `ACCOUNT_CHANGED` | The browser now holds another account. Confirm it and restart the server. |
| `CURSOR_INVALID` | The cursor does not match this request. Repeat every argument of the call that returned it, or start without a cursor. |
| `CURSOR_EXPIRED` | The cursor's session ended. Start again without a cursor. |
| `PLAYLIST_UNAVAILABLE` | The playlist does not exist or this account cannot use it. |
| `PLAYLIST_ITEM_NOT_FOUND` | A video to move is not in the playlist. Nothing was sent. |
| `PLAYLIST_ITEM_AMBIGUOUS` | A video to move is listed twice. Nothing was sent. |
| `PLAYLIST_TOO_LONG` | The playlist exceeds 60 pages for a move. Nothing was sent. |
| `CHANNEL_UNAVAILABLE` | The channel does not exist or is unavailable. |
| `VIDEO_UNAVAILABLE` | The video does not exist or is unavailable. |
| `COMMENTS_UNAVAILABLE` | The video or comment does not exist, comments are turned off, or the comment has no replies. YouTube does not say which. |
| `COMMENT_NOT_FOUND` | The comment to delete or answer is not on the video. Nothing was sent. |
| `COMMENT_NOT_OWNED` | Another account wrote the comment to delete. Nothing was sent. |
| `SORT_UNAVAILABLE` | YouTube shows no such order for this channel. Read it again without `sort` for newest first. |
| `CHANNEL_NOT_SUBSCRIBED` | A bell change for a channel the account does not follow. Nothing was sent. |
| `RATE_LIMITED` | YouTube rate limited the request. Wait. |
| `UPSTREAM_BLOCKED` | YouTube asked for a bot check. Stop and check the browser. |
| `UPSTREAM_CHANGED` | YouTube answered in a shape this server does not support. |
| `UPSTREAM_UNAVAILABLE` | YouTube or the network failed, or the request was cancelled before sending. |
| `TIMEOUT` | The call took longer than 30 seconds. For a write, nothing was sent. |
| `WRITE_OUTCOME_UNKNOWN` | A sent write may or may not have applied. Read the target before retrying. |
