const messages = {
  BROWSER_UNAVAILABLE:
    "Browser session unavailable. Check the browser and its CDP endpoint.",
  AUTH_REQUIRED: "Sign in to YouTube in the browser, then try again.",
  ACCOUNT_CHANGED:
    "Browser account changed. Confirm the account and restart this server.",
  CURSOR_INVALID:
    "Cursor does not match this request. Repeat every argument of the call that returned it, or start without a cursor.",
  CURSOR_EXPIRED: "Cursor expired. Start again without a cursor.",
  PLAYLIST_UNAVAILABLE: "Playlist is unavailable to this account.",
  CHANNEL_UNAVAILABLE: "Channel does not exist or is unavailable.",
  VIDEO_UNAVAILABLE: "Video does not exist or is unavailable.",
  COMMENTS_UNAVAILABLE:
    "No comments to read: the video or comment does not exist, comments are turned off, or the comment has no replies.",
  COMMENT_NOT_FOUND: "The comment is not on this video. Nothing was sent.",
  COMMENT_NOT_OWNED:
    "Another account wrote this comment, so it was not deleted.",
  SORT_UNAVAILABLE:
    "YouTube shows no such order for this channel. Read it again without sort for newest first.",
  PLAYLIST_ITEM_NOT_FOUND: "A requested video is not in this playlist.",
  PLAYLIST_ITEM_AMBIGUOUS:
    "A requested video appears more than once in this playlist.",
  CHANNEL_NOT_SUBSCRIBED:
    "This account is not subscribed to the channel. Subscribe first.",
  PLAYLIST_TOO_LONG:
    "The playlist is too long to locate its entries; nothing was changed.",
  RATE_LIMITED: "YouTube rate limited this request. Try again later.",
  UPSTREAM_BLOCKED: "YouTube blocked this request.",
  UPSTREAM_CHANGED: "YouTube returned an unsupported response.",
  UPSTREAM_UNAVAILABLE: "YouTube data is currently unavailable.",
  TIMEOUT: "Request timed out.",
  WRITE_OUTCOME_UNKNOWN:
    "The change was sent but its result is unknown. Read the target before retrying; repeating a create or add can duplicate it.",
} as const;
export type ErrorCode = keyof typeof messages;

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === "string" && Object.hasOwn(messages, value);
}

export class SafeError extends Error {
  readonly code: ErrorCode;
  constructor(code: ErrorCode) {
    super(messages[code]);
    this.code = code;
    this.name = "SafeError";
  }
}

export function safeError(error: unknown): SafeError {
  return error instanceof SafeError
    ? new SafeError(error.code)
    : new SafeError("UPSTREAM_UNAVAILABLE");
}

export function errorResult(error: unknown) {
  const { code, message } = safeError(error);
  return {
    isError: true,
    content: [
      { type: "text" as const, text: JSON.stringify({ code, message }) },
    ],
  };
}
