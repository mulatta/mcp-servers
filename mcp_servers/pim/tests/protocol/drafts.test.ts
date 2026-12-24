import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { captureLogs } from "../fixtures/log.ts";
import type { MethodCall } from "../fixtures/stalwart.ts";

let env: Connected;
afterEach(() => env.stop());
const calls = () =>
  env.stalwart.jmapRequests.flatMap((request) => request.calls);
const sentMethods = () => calls().map(([name]) => name);

const boxes = [
  { id: "inbox", role: "inbox" },
  { id: "drafts", role: "drafts" },
  { id: "sent", role: "sent" },
];
const identities = [{ id: "i1", name: "Tester", email: "tester@example.test" }];
const original = {
  id: "o1",
  subject: "Lunch?",
  messageId: ["orig@example.test"],
  references: ["root@example.test"],
};
const draft = {
  id: "d1",
  mailboxIds: { drafts: true },
  keywords: { $draft: true, $seen: true },
  from: [{ name: "Tester", email: "tester@example.test" }],
  to: [{ name: null, email: "friend@example.test" }],
};
const copiedDraft = {
  ...draft,
  id: "d3",
  cc: [{ name: null, email: "nobody@example.test" }],
  bcc: [{ name: null, email: "dropped@host.invalid" }],
};

type Answers = Record<
  string,
  (args: Record<string, unknown>) => Record<string, unknown>[]
>;
/** A JMAP handler with fixed reads and per-method answers for writes. */
function server(writes: Answers) {
  return (requestCalls: MethodCall[]) =>
    requestCalls.flatMap(([name, args, id]): MethodCall[] => {
      if (name === "Mailbox/get") return [[name, { list: boxes }, id]];
      if (name === "Identity/get")
        return [[name, { list: identities, notFound: [] }, id]];
      if (name === "Email/get") {
        const ids = args.ids as string[];
        const properties = ["id", ...(args.properties as string[])];
        const known = [original, draft, copiedDraft]
          .filter((email) => ids.includes(email.id))
          .map((email) =>
            Object.fromEntries(
              Object.entries(email).filter(([key]) => properties.includes(key)),
            ),
          );
        return [
          [
            name,
            {
              list: known,
              notFound: ids.filter((x) => !known.some((e) => e.id === x)),
            },
            id,
          ],
        ];
      }
      if (
        name === "EmailSubmission/get" &&
        !requestCalls.some(
          ([method, args]) =>
            method === "EmailSubmission/set" &&
            writes[method]?.(args)[0]?.created,
        )
      )
        return [["error", { type: "invalidResultReference" }, id]];
      const answers = writes[name];
      if (!answers) return [["error", { type: "unknownMethod" }, id]];
      return answers(args).map((answer, index): MethodCall => [
        index === 0 ? name : "Email/set",
        answer,
        id,
      ]);
    });
}

describe("draft", () => {
  test("creates a draft in Drafts from the identity, as a reply", async () => {
    env = await connected({ tools: ["pim_create_draft"] });
    env.stalwart.jmap = server({
      "Email/set": () => [{ created: { draft: { id: "d9", threadId: "t9" } } }],
    });
    const result = await env.call("pim_create_draft", {
      to: [{ email: "friend@example.test", name: "Friend" }],
      text_body: "Sure, noon works.",
      reply_to_email_id: "o1",
    });
    expect(result.structured).toEqual({ email_id: "d9" });
    const create = calls().find(([name]) => name === "Email/set")![1]
      .create as Record<string, Record<string, unknown>>;
    expect(create.draft).toEqual({
      mailboxIds: { drafts: true },
      keywords: { $draft: true, $seen: true },
      from: [{ name: "Tester", email: "tester@example.test" }],
      to: [{ name: "Friend", email: "friend@example.test" }],
      cc: [],
      bcc: [],
      subject: "Re: Lunch?",
      inReplyTo: ["orig@example.test"],
      references: ["root@example.test", "orig@example.test"],
      textBody: [{ partId: "body", type: "text/plain" }],
      bodyValues: { body: { value: "Sure, noon works." } },
    });
    expect(sentMethods()).not.toContain("EmailSubmission/set");
  });

  test("a new draft needs a subject and an unknown identity is refused", async () => {
    env = await connected({ tools: ["pim_create_draft"] });
    env.stalwart.jmap = server({});
    expect(
      (
        await env.client.callTool({
          name: "pim_create_draft",
          arguments: { to: [{ email: "a@example.test" }], text_body: "x" },
        })
      ).isError,
    ).toBe(true);
    const unknown = await env.call("pim_create_draft", {
      to: [{ email: "a@example.test" }],
      subject: "Hi",
      text_body: "x",
      identity_id: "nope",
    });
    expect(unknown.error?.code).toBe("NOT_FOUND");
    expect(sentMethods()).not.toContain("Email/set");
  });

  test("updating replaces the draft in one request", async () => {
    env = await connected({ tools: ["pim_update_draft"] });
    env.stalwart.jmap = server({
      "Email/set": () => [
        { created: { draft: { id: "d2" } }, destroyed: ["d1"] },
      ],
    });
    const result = await env.call("pim_update_draft", {
      email_id: "d1",
      to: [{ email: "a@example.test" }],
      subject: "Hi",
      text_body: "v2",
    });
    expect(result.structured).toEqual({ email_id: "d2", replaced: "d1" });
    const set = calls().find(([name]) => name === "Email/set")![1];
    expect(set.destroy).toEqual(["d1"]);
  });

  test("only drafts in Drafts may be changed or deleted", async () => {
    env = await connected({ tools: ["pim_delete_draft", "pim_update_draft"] });
    env.stalwart.jmap = server({ "Email/set": () => [{ destroyed: ["d1"] }] });
    expect(
      (await env.call("pim_delete_draft", { email_id: "o1" })).error?.code,
    ).toBe("NOT_A_DRAFT");
    expect(
      (
        await env.call("pim_update_draft", {
          email_id: "o1",
          to: [{ email: "a@example.test" }],
          subject: "x",
          text_body: "y",
        })
      ).error?.code,
    ).toBe("NOT_A_DRAFT");
    expect(sentMethods()).not.toContain("Email/set");
    expect(
      (await env.call("pim_delete_draft", { email_id: "d1" })).structured,
    ).toEqual({ deleted: "d1" });
  });
});

const queued = {
  delivered: "queued",
  smtpReply: "250 2.1.5 Queued",
  displayed: "unknown",
};
const noMailbox = {
  delivered: "no",
  smtpReply: "550 5.1.2 Mailbox does not exist.",
  displayed: "unknown",
};
const submitted = (
  emailId: string,
  deliveryStatus: Record<string, unknown>,
): Answers => ({
  "EmailSubmission/set": () => [
    { created: { send: { id: "s1" } } },
    { updated: { [emailId]: null } },
  ],
  "EmailSubmission/get": () => [{ list: [{ deliveryStatus }], notFound: [] }],
});
const methods = (name: string) => calls().filter(([method]) => method === name);

describe("send", () => {
  const hello = {
    to: [{ email: "friend@example.test" }],
    subject: "Hello",
    text_body: "Hi!",
  };
  const storing: Answers = {
    "Email/set": () => [{ created: { draft: { id: "d7" } } }],
  };

  test("sends a draft and moves it to Sent", async () => {
    env = await connected({ tools: ["pim_send_draft"] });
    env.stalwart.jmap = server(
      submitted("d1", { "friend@example.test": queued }),
    );
    expect(
      (await env.call("pim_send_draft", { email_id: "d1" })).structured,
    ).toEqual({
      email_id: "d1",
      submission_id: "s1",
      recipients: [{ email: "friend@example.test", status: "queued" }],
    });
    const submit = methods("EmailSubmission/set")[0]![1];
    expect(submit.create).toEqual({
      send: { identityId: "i1", emailId: "d1" },
    });
    expect(submit.onSuccessUpdateEmail).toEqual({
      "#send": {
        "mailboxIds/drafts": null,
        "mailboxIds/sent": true,
        "keywords/$draft": null,
      },
    });
  });

  test("composes and sends in one request", async () => {
    env = await connected({ tools: ["pim_send_email"] });
    env.stalwart.jmap = server({
      ...storing,
      ...submitted("d7", { "friend@example.test": queued }),
    });
    const result = await env.call("pim_send_email", hello);
    expect(result.structured).toMatchObject({
      email_id: "d7",
      submission_id: "s1",
    });
    const request = env.stalwart.jmapRequests.at(-1)!.calls;
    expect(request.map(([name]) => name)).toEqual([
      "Email/set",
      "EmailSubmission/set",
      "EmailSubmission/get",
    ]);
    expect(request[1]![1].create).toEqual({
      send: { identityId: "i1", emailId: "#draft" },
    });
  });

  test("names the refused recipients when others are queued", async () => {
    env = await connected({ tools: ["pim_send_email"] });
    env.stalwart.jmap = server({
      ...storing,
      ...submitted("d7", {
        "friend@example.test": queued,
        "nobody@example.test": noMailbox,
      }),
    });
    const result = await env.call("pim_send_email", {
      ...hello,
      to: [{ email: "Friend@Example.test" }],
      cc: [{ email: "nobody@example.test" }, { email: "friend@example.test" }],
      bcc: [{ email: "dropped@host.invalid" }],
    });
    expect(result.structured?.recipients).toEqual([
      { email: "Friend@Example.test", status: "queued" },
      {
        email: "nobody@example.test",
        status: "refused",
        smtp_reply: "550 5.1.2 Mailbox does not exist.",
      },
      { email: "dropped@host.invalid", status: "refused" },
    ]);
    expect(methods("Email/set")).toHaveLength(1);
  });

  test("names the refused cc and bcc recipients of a stored draft", async () => {
    env = await connected({ tools: ["pim_send_draft"] });
    env.stalwart.jmap = server(
      submitted("d3", {
        "friend@example.test": queued,
        "nobody@example.test": noMailbox,
      }),
    );
    expect(
      (await env.call("pim_send_draft", { email_id: "d3" })).structured
        ?.recipients,
    ).toEqual([
      { email: "friend@example.test", status: "queued" },
      {
        email: "nobody@example.test",
        status: "refused",
        smtp_reply: "550 5.1.2 Mailbox does not exist.",
      },
      { email: "dropped@host.invalid", status: "refused" },
    ]);
  });

  test.each(["yes", "unknown"])(
    "an accepted recipient whose delivery reads %s stays sent",
    async (delivered) => {
      env = await connected({ tools: ["pim_send_draft"] });
      env.stalwart.jmap = server({
        ...submitted("d1", { "friend@example.test": { ...queued, delivered } }),
        "Email/set": () => [{ updated: { d1: null } }],
      });
      expect(
        (await env.call("pim_send_draft", { email_id: "d1" })).structured,
      ).toEqual({
        email_id: "d1",
        submission_id: "s1",
        recipients: [{ email: "friend@example.test", status: "queued" }],
      });
      expect(methods("Email/set")).toHaveLength(0);
    },
  );

  test("puts the email back in Drafts when every recipient is refused", async () => {
    const { logger, records, flush } = captureLogs();
    env = await connected({ tools: ["pim_send_draft"], logger });
    env.stalwart.jmap = server({
      ...submitted("d1", { "friend@example.test": noMailbox }),
      "Email/set": () => [{ updated: { d1: null } }],
    });
    const { error } = await env.call("pim_send_draft", { email_id: "d1" });
    expect(error).toMatchObject({
      code: "RECIPIENTS_REFUSED",
      details: {
        applied: [],
        stopped_at: "submit",
        email_id: "d1",
        recipients: [
          {
            email: "friend@example.test",
            status: "refused",
            smtp_reply: "550 5.1.2 Mailbox does not exist.",
          },
        ],
      },
    });
    expect(methods("Email/set").map(([, args]) => args.update)).toEqual([
      {
        d1: {
          "mailboxIds/drafts": true,
          "mailboxIds/sent": null,
          "keywords/$draft": true,
        },
      },
    ]);
    expect(methods("EmailSubmission/set")).toHaveLength(1);
    await flush();
    expect(records).toContainEqual(
      expect.objectContaining({
        event: "request.end",
        code: "RECIPIENTS_REFUSED",
      }),
    );
    expect(JSON.stringify(records)).not.toMatch(/example\.test|550|d1/);
  });

  test("a refused email that stays in Sent is reported with its ID", async () => {
    env = await connected({ tools: ["pim_send_draft"], timeoutMs: 500 });
    const refusedByAll = submitted("d1", { "friend@example.test": noMailbox });
    const details = {
      applied: ["submit", "file_in_sent"],
      stopped_at: "return_to_drafts",
      email_id: "d1",
      submission_id: "s1",
      recipients: [{ email: "friend@example.test", status: "refused" }],
    };
    env.stalwart.jmap = server({
      ...refusedByAll,
      "Email/set": () => [{ notUpdated: { d1: { type: "forbidden" } } }],
    });
    expect(
      (await env.call("pim_send_draft", { email_id: "d1" })).error,
    ).toMatchObject({
      code: "PARTLY_APPLIED",
      details: { ...details, reason: "WRITE_REJECTED" },
    });
    const answering = server(refusedByAll);
    env.stalwart.jmap = (requestCalls) =>
      requestCalls[0]![0] === "Email/set"
        ? new Promise(() => {})
        : answering(requestCalls);
    expect(
      (await env.call("pim_send_draft", { email_id: "d1" })).error,
    ).toMatchObject({ code: "WRITE_OUTCOME_UNKNOWN", details });
  });

  test("a refused submission leaves the draft and changes nothing else", async () => {
    env = await connected({ tools: ["pim_send_draft", "pim_send_email"] });
    env.stalwart.jmap = server({
      ...storing,
      "EmailSubmission/set": () => [
        { notCreated: { send: { type: "forbiddenToSend" } } },
      ],
    });
    const draftRefused = await env.call("pim_send_draft", { email_id: "d1" });
    expect(draftRefused.error?.code).toBe("WRITE_REJECTED");
    expect(draftRefused.error?.details).toBeUndefined();
    expect((await env.call("pim_send_email", hello)).error).toMatchObject({
      code: "PARTLY_APPLIED",
      details: {
        applied: ["store_draft"],
        stopped_at: "submit",
        reason: "WRITE_REJECTED",
        email_id: "d7",
      },
    });
  });

  test("an email whose addresses are all dropped is refused by everyone", async () => {
    env = await connected({ tools: ["pim_send_email"] });
    env.stalwart.jmap = server({
      ...storing,
      "EmailSubmission/set": () => [
        { notCreated: { send: { type: "noRecipients" } } },
      ],
    });
    expect((await env.call("pim_send_email", hello)).error).toMatchObject({
      code: "RECIPIENTS_REFUSED",
      details: {
        applied: ["store_draft"],
        email_id: "d7",
        recipients: [{ email: "friend@example.test", status: "refused" }],
      },
    });
    expect(methods("Email/set")).toHaveLength(1);
  });

  test("a draft that is not stored is the reported cause", async () => {
    env = await connected({ tools: ["pim_send_email"] });
    env.stalwart.jmap = server({
      "Email/set": () => [{ notCreated: { draft: { type: "tooLarge" } } }],
      "EmailSubmission/set": () => [{}],
    });
    const answering = env.stalwart.jmap;
    env.stalwart.jmap = async (requestCalls, using) =>
      ((await answering(requestCalls, using)) as MethodCall[]).map((entry) =>
        entry[0] === "EmailSubmission/set"
          ? ["error", { type: "invalidResultReference" }, entry[2]]
          : entry,
      );
    expect((await env.call("pim_send_email", hello)).error?.code).toBe(
      "INVALID_REQUEST",
    );
  });

  test("a lost answer to the submission is unknown", async () => {
    env = await connected({ tools: ["pim_send_draft", "pim_send_email"] });
    env.stalwart.jmap = server({
      ...storing,
      "EmailSubmission/set": () => [{}],
    });
    expect(
      (await env.call("pim_send_draft", { email_id: "d1" })).error?.code,
    ).toBe("WRITE_OUTCOME_UNKNOWN");
    expect((await env.call("pim_send_email", hello)).error).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details: {
        applied: ["store_draft"],
        stopped_at: "submit",
        email_id: "d7",
      },
    });
  });

  test("a submitted email that is not filed in Sent is reported", async () => {
    env = await connected({ tools: ["pim_send_draft"] });
    const taken = submitted("d1", { "friend@example.test": queued });
    const details = {
      applied: ["submit"],
      stopped_at: "file_in_sent",
      email_id: "d1",
      submission_id: "s1",
      recipients: [{ email: "friend@example.test", status: "queued" }],
    };
    env.stalwart.jmap = server({
      ...taken,
      "EmailSubmission/set": () => [
        { created: { send: { id: "s1" } } },
        { notUpdated: { d1: { type: "overQuota" } } },
      ],
    });
    expect(
      (await env.call("pim_send_draft", { email_id: "d1" })).error,
    ).toMatchObject({
      code: "PARTLY_APPLIED",
      details: { ...details, reason: "WRITE_REJECTED" },
    });
    env.stalwart.jmap = server({
      ...taken,
      "EmailSubmission/set": () => [{ created: { send: { id: "s1" } } }],
    });
    expect(
      (await env.call("pim_send_draft", { email_id: "d1" })).error,
    ).toMatchObject({ code: "WRITE_OUTCOME_UNKNOWN", details });
    expect(methods("EmailSubmission/set")).toHaveLength(2);
    expect(methods("Email/set")).toHaveLength(0);
  });

  test("a submission whose recipients cannot be read is unknown", async () => {
    env = await connected({ tools: ["pim_send_draft"] });
    env.stalwart.jmap = server({
      ...submitted("d1", {}),
      "EmailSubmission/get": () => [{ list: [], notFound: ["s1"] }],
    });
    expect(
      (await env.call("pim_send_draft", { email_id: "d1" })).error,
    ).toMatchObject({
      code: "WRITE_OUTCOME_UNKNOWN",
      details: {
        applied: ["submit", "file_in_sent"],
        stopped_at: "check_recipients",
        email_id: "d1",
        submission_id: "s1",
      },
    });
    expect(methods("Email/set")).toHaveLength(0);
  });

  test("only drafts are sent", async () => {
    env = await connected({ tools: ["pim_send_draft"] });
    env.stalwart.jmap = server({});
    expect(
      (await env.call("pim_send_draft", { email_id: "o1" })).error?.code,
    ).toBe("NOT_A_DRAFT");
    expect(sentMethods()).not.toContain("EmailSubmission/set");
  });
});
