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

describe("reply_all", () => {
  const person = (email: string, name: string | null = null) => ({
    name,
    email,
  });
  const addressed = (headers: Record<string, unknown[][]>): Email => ({
    ...received,
    ...Object.fromEntries(
      ["From", "Reply-To", "To", "Cc"].map((name) => [
        `header:${name}:asAddresses:all`,
        headers[name] ?? [],
      ]),
    ),
  });
  const team = addressed({
    From: [[person("boss@example.test", "Boss")]],
    To: [[person("Tester@Example.test"), person("a@example.test", "A")]],
    Cc: [[person("b@example.test"), person("A@example.test")]],
  });
  const answer = (email: Email, more: Record<string, unknown> = {}) => {
    const args = {
      text_body: "Yes.",
      reply_to_email_id: "r1",
      reply_all: true,
      ...more,
    };
    return start([email]).then(async (mail) => {
      const { structured, error } = await env.call("pim_create_draft", args);
      const draft = structured && mail.email(structured.email_id);
      const emails = (list: unknown) =>
        (list as { email: string }[]).map(({ email }) => email);
      return {
        code: error?.code,
        ids: mail.ids,
        draft,
        to: draft && emails(draft.to),
        cc: draft && emails(draft.cc),
        bcc: draft && emails(draft.bcc),
      };
    });
  };

  test("answers the sender and everybody else once, without the account", async () => {
    const { draft } = await answer(team);
    expect(draft).toMatchObject({
      to: [person("boss@example.test", "Boss"), person("a@example.test", "A")],
      cc: [person("b@example.test")],
      bcc: [],
      subject: "Re: Lunch?",
      inReplyTo: ["r1@example.test"],
    });
  });

  test("answers Reply-To instead of the sender", async () => {
    const list = {
      ...team,
      ...{
        "header:Reply-To:asAddresses:all": [[person("list@example.test")]],
      },
    };
    expect((await answer(list)).to).toEqual([
      "list@example.test",
      "a@example.test",
    ]);
  });

  test("goes to the same people again after an email of the account", async () => {
    const own = addressed({
      From: [[person("Tester@example.test")]],
      "Reply-To": [[person("support@example.test")]],
      To: [[person("a@example.test")]],
      Cc: [[person("b@example.test")]],
    });
    expect(await answer({ ...own, mailboxIds: { sent: true } })).toMatchObject({
      to: ["a@example.test"],
      cc: ["b@example.test"],
    });
  });

  test("answers Reply-To of a contact form that writes as the account", async () => {
    const form = addressed({
      From: [[person("tester@example.test")]],
      "Reply-To": [[person("customer@example.test")]],
      To: [[person("tester@example.test")]],
      Cc: [[person("staff@example.test")]],
    });
    expect(await answer(form)).toMatchObject({
      to: ["customer@example.test"],
      cc: ["staff@example.test"],
    });
  });

  test("adds the people that the caller names, where the caller puts them", async () => {
    expect(
      await answer(team, {
        to: [{ email: "new@example.test" }],
        cc: [{ email: "A@Example.test" }, { email: "tester@example.test" }],
        bcc: [{ email: "b@example.test" }],
      }),
    ).toMatchObject({
      to: ["new@example.test", "boss@example.test"],
      cc: ["A@Example.test", "tester@example.test"],
      bcc: ["b@example.test"],
    });
  });

  test("reads every header of one name and skips names without an address", async () => {
    const twice = addressed({
      From: [[person("boss@example.test")]],
      Cc: [
        [person("a@example.test")],
        [
          { name: "undisclosed", email: null } as never,
          person("b@example.test"),
        ],
      ],
    });
    expect((await answer(twice)).cc).toEqual([
      "a@example.test",
      "b@example.test",
    ]);
  });

  test("is refused when nobody but the account is left", async () => {
    const note = addressed({
      From: [[person("tester@example.test")]],
      To: [[person("TESTER@example.test")]],
    });
    expect(await answer(note)).toMatchObject({
      code: "NOBODY_TO_ANSWER",
      ids: ["r1"],
    });
    await env.stop();
    expect(
      await answer(note, { to: [{ email: "a@example.test" }] }),
    ).toMatchObject({ to: ["a@example.test"] });
  });

  test("lists everybody that a sent reply goes to", async () => {
    const mail = await start([team]);
    mail.deliveryStatus = {
      "boss@example.test": queued,
      "a@example.test": queued,
      "b@example.test": refused,
    };
    const { structured } = await env.call("pim_send_email", {
      text_body: "Yes.",
      reply_to_email_id: "r1",
      reply_all: true,
    });
    expect(structured).toMatchObject({
      recipients: [
        { email: "boss@example.test", status: "queued" },
        { email: "a@example.test", status: "queued" },
        { email: "b@example.test", status: "refused" },
      ],
      original: { status: "marked" },
    });
  });
});
