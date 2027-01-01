const messages = {
  BROWSER_UNAVAILABLE:
    "Browser session unavailable. Check the browser and its CDP endpoint.",
  AUTH_REQUIRED: "Sign in to Instagram in the browser, then try again.",
  ACCOUNT_CHANGED:
    "Browser account changed. Confirm the account and restart this server.",
  CURSOR_INVALID:
    "Cursor does not match this request. Repeat every argument of the call that returned it, or start without a cursor.",
  COLLECTION_UNAVAILABLE:
    "Collection does not exist or is unavailable to this account. List the collections for current IDs.",
  COLLECTION_NAME_MISMATCH:
    "The collection has another name, so nothing was sent. List the collections and check the ID.",
  WRITE_OUTCOME_UNKNOWN:
    "The write may have been applied. List the collections before trying again, because repeating a create makes a second collection.",
  RATE_LIMITED: "Instagram rate limited this request. Try again later.",
  UPSTREAM_BLOCKED:
    "Instagram restricted this account or asks its owner for a check. Stop, and look at Instagram in the browser.",
  UPSTREAM_CHANGED: "Instagram returned an unsupported response.",
  UPSTREAM_UNAVAILABLE: "Instagram is currently unavailable.",
  TIMEOUT: "Request timed out.",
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
