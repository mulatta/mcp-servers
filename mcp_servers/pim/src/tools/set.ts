import { z } from "zod";
import { SafeError, type ErrorCode } from "../errors.ts";
import { withDeadline } from "../deadline.ts";
import type { Attempt } from "../jmap/client.ts";
import type { ToolContext } from "./define.ts";
import { expect } from "./schema.ts";

// RFC 8620 5.3 and the object specifications: a SetError means that one
// object was not changed.
const setErrors: Record<string, ErrorCode> = {
  notFound: "NOT_FOUND",
  mailboxHasEmail: "MAILBOX_NOT_EMPTY",
  mailboxHasChild: "MAILBOX_NOT_EMPTY",
  invalidProperties: "INVALID_REQUEST",
  invalidPatch: "INVALID_REQUEST",
  tooLarge: "INVALID_REQUEST",
  blobNotFound: "INVALID_REQUEST",
  invalidScript: "INVALID_REQUEST",
  invalidSieve: "INVALID_REQUEST",
  invalidEmail: "INVALID_REQUEST",
  alreadyExists: "INVALID_REQUEST",
  tooManyRecipients: "INVALID_REQUEST",
  noRecipients: "RECIPIENTS_REFUSED",
  invalidRecipients: "INVALID_REQUEST",
};
const setError = z.object({ type: z.string().catch("") });
const setErrorCode = ({ type }: z.infer<typeof setError>): ErrorCode =>
  setErrors[type] ?? "WRITE_REJECTED";
const refusals = z.record(z.string(), setError).nullable().optional();

const setResponse = z.object({
  created: z
    .record(z.string(), z.object({ id: z.string() }).loose())
    .nullable()
    .optional(),
  updated: z.record(z.string(), z.unknown()).nullable().optional(),
  destroyed: z.array(z.string()).nullable().optional(),
  notCreated: refusals,
  notUpdated: refusals,
  notDestroyed: refusals,
});

export interface Outcome {
  done: string[];
  failed: { id: string; code: ErrorCode }[];
}

/**
 * Which of `ids` a /set answer confirms for `kind`. An ID the answer neither
 * confirms nor refuses makes the whole outcome unknown, because the server
 * may have applied it. Nothing confirmed at all is the first refusal's error.
 */
export function outcome(
  answer: unknown,
  kind: "updated" | "destroyed",
  ids: string[],
): Outcome {
  const response = expect(setResponse, answer);
  const refused =
    kind === "updated" ? response.notUpdated : response.notDestroyed;
  const confirmed = new Set(
    kind === "updated"
      ? Object.keys(response.updated ?? {})
      : (response.destroyed ?? []),
  );
  const result: Outcome = { done: [], failed: [] };
  for (const id of ids) {
    if (confirmed.has(id)) result.done.push(id);
    else if (refused?.[id])
      result.failed.push({ id, code: setErrorCode(refused[id]) });
    else throw new SafeError("WRITE_OUTCOME_UNKNOWN");
  }
  if (!result.done.length) throw new SafeError(result.failed[0]!.code);
  return result;
}

/** The server ID of the object created as `key`, or the refusal's error. */
export function created(answer: unknown, key: string): string {
  const response = expect(setResponse, answer);
  const made = response.created?.[key];
  if (made) return made.id;
  const refusal = response.notCreated?.[key];
  if (refusal) throw new SafeError(setErrorCode(refusal));
  throw new SafeError("WRITE_OUTCOME_UNKNOWN");
}

export const newState = (answer: unknown): string =>
  expect(z.object({ newState: z.string() }), answer).newState;

/** Like `outcome` for one object, as an error when it was refused. */
export function single(
  answer: unknown,
  kind: "updated" | "destroyed",
  id: string,
) {
  outcome(answer, kind, [id]);
}

/**
 * What the call returns after a confirmed write. Each step has the name of the
 * mark that the result carries unless the step succeeds. No step can turn the
 * write into an error.
 */
export async function afterWrite(
  { signal, attempt }: ToolContext,
  written: Record<string, unknown>,
  steps: Record<string, (signal: AbortSignal) => Promise<boolean>>,
) {
  const marks = Object.fromEntries(
    Object.keys(steps).map((mark) => [mark, true]),
  );
  attempt.result = { ...written, ...marks };
  for (const [mark, step] of Object.entries(steps)) {
    if (await withDeadline(signal, 10_000, step).catch(() => false))
      delete marks[mark];
    attempt.result = { ...written, ...marks };
  }
  return attempt.result;
}

export async function inReadState<T>(
  attempt: Attempt,
  run: () => Promise<T>,
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!(error instanceof SafeError) || error.code !== "STATE_CHANGED")
      throw error;
    attempt.dispatched = false;
    return run();
  }
}
