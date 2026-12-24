import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { Mail, type Email } from "../fixtures/mail.ts";

let env: Connected;
afterEach(() => env.stop());

const queued = { delivered: "unknown", smtpReply: "250 2.1.5 Queued" };
const refused = { delivered: "no", smtpReply: "550 5.1.2 No such mailbox." };
const friend = { name: null, email: "friend@example.test" };
const received: Email = {
  id: "r1",
  threadId: "t1",
  subject: "Lunch?",
  messageId: ["r1@example.test"],
  mailboxIds: { inbox: true },
  keywords: { $seen: true },
};
const reply: Email = {
  id: "d1",
  threadId: "t1",
  subject: "Re: Lunch?",
  headers: [],
  mailboxIds: { drafts: true },
  keywords: { $draft: true, $seen: true },
  from: [{ name: "Tester", email: "tester@example.test" }],
  to: [friend],
  inReplyTo: ["r1@example.test"],
  references: ["root@example.test", "r1@example.test"],
};

const start = async (emails: Email[], timeoutMs?: number) => {
  const mail = new Mail(...emails);
  mail.deliveryStatus = { "friend@example.test": queued };
  env = await connected({
    tools: [
      "pim_create_draft",
      "pim_update_draft",
      "pim_send_draft",
      "pim_send_email",
    ],
    ...(timeoutMs ? { timeoutMs } : {}),
  });
  env.stalwart.jmap = mail.handle;
  return mail;
};
const sendDraft = (email_id = "d1") => env.call("pim_send_draft", { email_id });
const answered = { $seen: true, $answered: true };

describe("the original of a sent email", () => {
  test("is marked as answered", async () => {
    const mail = await start([received]);
    const { structured } = await env.call("pim_send_email", {
      to: [{ email: "friend@example.test" }],
      text_body: "Noon.",
      reply_to_email_id: "r1",
    });
    expect(structured).toMatchObject({
      recipients: [{ email: "friend@example.test", status: "queued" }],
      original: { flag: "answered", status: "marked", email_ids: ["r1"] },
    });
    expect(mail.email("r1").keywords).toEqual(answered);
  });

  test("is found in the thread of a draft, in each copy", async () => {
    const copy = { ...received, id: "r2" };
    const other = { ...received, id: "r3", messageId: ["r3@example.test"] };
    const mail = await start([received, copy, other, reply]);
    expect((await sendDraft()).structured?.original).toEqual({
      flag: "answered",
      status: "marked",
      email_ids: ["r1", "r2"],
    });
    expect(mail.email("r1").keywords).toEqual(answered);
    expect(mail.email("r2").keywords).toEqual(answered);
    expect(mail.email("r3").keywords).toEqual({ $seen: true });
  });

  test("names only the copies that were marked", async () => {
    const mail = await start([received, { ...received, id: "r2" }, reply]);
    mail.replacedAnswers = {
      "Email/set": ({ update }) =>
        (update as object | undefined) && "r1" in (update as object)
          ? [
              {
                updated: { r2: null },
                notUpdated: { r1: { type: "forbidden" } },
              },
            ]
          : (undefined as never),
    };
    expect((await sendDraft()).structured?.original).toEqual({
      flag: "answered",
      status: "marked",
      email_ids: ["r2"],
    });
  });

  test.each([
    ["was deleted", [reply]],
    ["is in another thread", [{ ...received, threadId: "t2" }, reply]],
  ])("is reported as not found when it %s", async (_what, emails) => {
    const mail = await start(emails);
    const { isError, structured } = await sendDraft();
    expect(isError).toBe(false);
    expect(structured?.original).toEqual({
      flag: "answered",
      status: "not_found",
    });
    expect(mail.submitted).toEqual(["d1"]);
  });

  test("does not turn a sent email into an error when it is not marked", async () => {
    const mail = await start([received, reply]);
    mail.refuse = (_write, { update }) =>
      update?.r1 ? { notUpdated: { r1: { type: "forbidden" } } } : undefined;
    const { isError, structured } = await sendDraft();
    expect(isError).toBe(false);
    expect(structured).toEqual({
      email_id: "d1",
      submission_id: "s1",
      recipients: [{ email: "friend@example.test", status: "queued" }],
      original: {
        flag: "answered",
        status: "failed",
        reason: "WRITE_REJECTED",
      },
    });
    expect(mail.email("d1").mailboxIds).toEqual({ sent: true });
  });

  test.each(["Thread/get", "Email/set"])(
    "does not turn a sent email into an error when %s hangs",
    async (method) => {
      const mail = await start([received, reply], 500);
      env.stalwart.jmap = (requestCalls) =>
        mail.submitted.length && requestCalls.some(([name]) => name === method)
          ? new Promise(() => {})
          : mail.handle(requestCalls);
      const { isError, structured } = await sendDraft();
      expect(isError).toBe(false);
      expect(structured).toMatchObject({
        submission_id: "s1",
        original: { status: "failed", reason: "WRITE_OUTCOME_UNKNOWN" },
      });
    },
  );

  test("stays as it is when nobody gets the email", async () => {
    const mail = await start([received, reply]);
    mail.deliveryStatus = { "friend@example.test": refused };
    expect((await sendDraft()).error?.code).toBe("RECIPIENTS_REFUSED");
    expect(mail.email("r1").keywords).toEqual({ $seen: true });
  });
});
