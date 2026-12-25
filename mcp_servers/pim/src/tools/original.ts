import { z } from "zod";
import { stoppedWrite } from "../errors.ts";
import type { Attempt, Jmap } from "../jmap/client.ts";
import type { ToolContext } from "./define.ts";
import { expect, getList } from "./schema.ts";
import { outcome } from "./set.ts";

export type Original = { flag: "answered" | "forwarded" } & (
  { email_id: string } | { messageIds: string[] }
);

export function originalOf({
  inReplyTo,
  references,
}: Partial<Record<"inReplyTo" | "references", string[] | null | undefined>>):
  Original | undefined {
  if (inReplyTo?.length) return { flag: "answered", messageIds: inReplyTo };
  const forwarded = references?.at(-1);
  return forwarded ? { flag: "forwarded", messageIds: [forwarded] } : undefined;
}

const identified = z.object({
  id: z.string(),
  messageId: z.array(z.string()).nullish(),
});

// Stalwart searches headers only when its operator turned that index on.
async function copiesInThread(
  jmap: Jmap,
  signal: AbortSignal,
  sentId: string,
  messageIds: string[],
) {
  const [, , emails] = await jmap.call(
    ["mail"],
    [
      ["Email/get", { ids: [sentId], properties: ["threadId"] }],
      [
        "Thread/get",
        {
          "#ids": {
            resultOf: "c0",
            name: "Email/get",
            path: "/list/*/threadId",
          },
        },
      ],
      [
        "Email/get",
        {
          "#ids": {
            resultOf: "c1",
            name: "Thread/get",
            path: "/list/*/emailIds",
          },
          properties: ["messageId"],
        },
      ],
    ],
    signal,
  );
  return expect(getList, emails)
    .list.map((email) => expect(identified, email))
    .filter(({ messageId }) => messageId?.some((id) => messageIds.includes(id)))
    .map(({ id }) => id);
}

async function mark(
  { jmap, signal }: ToolContext,
  sentId: string,
  original: Original,
) {
  const { flag } = original;
  const attempt: Attempt = { dispatched: false };
  try {
    const email_ids =
      "email_id" in original
        ? [original.email_id]
        : await copiesInThread(jmap, signal, sentId, original.messageIds);
    if (!email_ids.length) return { flag, status: "not_found" };
    const patch = { [`keywords/$${flag}`]: true };
    const [answer] = await jmap.call(
      ["mail"],
      [
        [
          "Email/set",
          { update: Object.fromEntries(email_ids.map((id) => [id, patch])) },
        ],
      ],
      signal,
      { attempt },
    );
    const { done } = outcome(answer, "updated", email_ids);
    return { flag, status: "marked", email_ids: done };
  } catch (error) {
    const { code } = stoppedWrite(error, undefined, attempt.dispatched);
    return { flag, status: "failed", reason: code };
  }
}

export async function withOriginal<Sent extends { email_id: string }>(
  context: ToolContext,
  sent: Sent,
  original: Original | undefined,
) {
  if (!original) return sent;
  context.attempt.result = {
    ...sent,
    original: {
      flag: original.flag,
      status: "failed",
      reason: "WRITE_OUTCOME_UNKNOWN",
    },
  };
  return { ...sent, original: await mark(context, sent.email_id, original) };
}
