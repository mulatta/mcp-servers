// Drives a running pim-mcp over HTTP against a real Stalwart: in the NixOS
// VM test, and on a test account of a live server (tests/live/run.ts).
// It exercises every tool, read and write, except the two that teach the
// spam filter, removes what it made, and prints step names and codes only.
import { setTimeout as sleep } from "node:timers/promises";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

const url = new URL(process.env.PIM_VM_URL ?? "http://127.0.0.1:8766/mcp");
const token = readFileSync(process.env.PIM_VM_TOKEN_FILE!, "utf8").trim();
const self = process.env.PIM_VM_ADDRESS!;
const friend = process.env.PIM_VM_FRIEND!;
const nobody = process.env.PIM_VM_NOBODY;
const stalwart = process.env.PIM_VM_STALWART!;
const user = process.env.PIM_VM_USER!;
const authorization = `Basic ${Buffer.from(`${user}:${process.env.PIM_VM_PASS}`).toString("base64")}`;

type Result = Record<string, any>;
class ToolError extends Error {
  readonly code: string;
  readonly details: Result;
  constructor(code: string, details: Result = {}) {
    super(code);
    this.code = code;
    this.details = details;
  }
}

let serial = 0;
/** One stateless JSON-RPC exchange with the server's /mcp endpoint. */
async function rpc(
  method: string,
  params: Record<string, unknown>,
): Promise<any> {
  const response = await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++serial, method, params }),
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${method}`);
  const body = (await response.json()) as {
    result?: unknown;
    error?: { message: string };
  };
  if (body.error) throw new Error(`${method}: ${body.error.message}`);
  return body.result;
}

async function call(
  name: string,
  args: Record<string, unknown> = {},
): Promise<Result> {
  const result = await rpc("tools/call", { name, arguments: args });
  const text = (result.content as { text: string }[])[0]?.text ?? "{}";
  if (result.isError) {
    const { code, details } = JSON.parse(text);
    throw new ToolError(code ?? text, details);
  }
  return result.structuredContent as Result;
}
async function refused(
  code: string,
  name: string,
  args: Record<string, unknown>,
): Promise<Result> {
  try {
    await call(name, args);
  } catch (error) {
    if (error instanceof ToolError && error.code === code) return error.details;
    throw error;
  }
  throw new Error(`${name} should fail with ${code}`);
}
function check(condition: unknown, what: string): asserts condition {
  if (!condition) throw new Error(`check failed: ${what}`);
}
async function until<T>(
  what: string,
  probe: () => Promise<T | undefined>,
): Promise<T> {
  for (let i = 0; i < 60; i++) {
    const value = await probe();
    if (value !== undefined) return value;
    await sleep(500);
  }
  throw new Error(`timed out waiting for ${what}`);
}
async function step(name: string, run: () => Promise<void>) {
  await run();
  console.log(`ok ${name}`);
}

async function caldav(name: string, body?: string) {
  const response = await fetch(
    `${stalwart}/dav/cal/${encodeURIComponent(user)}/default/${name}.ics`,
    {
      method: body === undefined ? "DELETE" : "PUT",
      headers: { authorization, "content-type": "text/calendar" },
      ...(body === undefined ? {} : { body }),
    },
  );
  if (!response.ok && !(body === undefined && response.status === 404))
    throw new Error(`HTTP ${response.status} for ${name}.ics`);
}
async function jmap(method: string, args: Result): Promise<Result> {
  const headers = { authorization, "content-type": "application/json" };
  const session = (await (
    await fetch(`${stalwart}/jmap/session`, { headers })
  ).json()) as Result;
  const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
  const response = await fetch(`${stalwart}/jmap/`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      using: ["core", "blob", "mail", "calendars", "contacts"].map(
        (name) => `urn:ietf:params:jmap:${name}`,
      ),
      methodCalls: [[method, { accountId, ...args }, "c0"]],
    }),
  });
  return ((await response.json()) as Result).methodResponses[0][1];
}
async function importEmail(
  message: string,
  mailbox: string,
  keywords: Record<string, boolean> = {},
): Promise<string> {
  const { created } = await jmap("Blob/upload", {
    create: { mail: { data: [{ "data:asText": message }] } },
  });
  const imported = await jmap("Email/import", {
    emails: {
      mail: {
        blobId: created.mail.id,
        mailboxIds: { [mailbox]: true },
        keywords,
      },
    },
  });
  return imported.created.mail.id;
}

const marker = `pim-vm-${crypto.randomUUID().slice(0, 8)}`;
const word = marker.replaceAll("-", "");
const roles: Record<string, string> = {};

await step("tools listed", async () => {
  const { tools } = await rpc("tools/list", {});
  check(tools.length === 41, "every tool allowed");
});

await step("mailboxes and identities", async () => {
  for (const box of (await call("pim_list_mailboxes")).items)
    if (box.role) roles[box.role] = box.mailbox_id;
  for (const role of ["inbox", "drafts", "sent", "trash", "junk"])
    check(roles[role], `${role} mailbox`);
  const { items } = await call("pim_list_identities");
  check(
    items.some((identity: Result) => identity.email === self),
    `identity for the account: ${JSON.stringify(items.map((i: Result) => i.email))}`,
  );
});

let draftId = "";
await step("draft create, update, delete", async () => {
  const draft = {
    to: [{ email: friend }],
    subject: `${marker} draft`,
    text_body: "first",
  };
  const { email_id } = await call("pim_create_draft", draft);
  await until("the draft in the search index", async () => {
    const { items } = await call("pim_search_emails", {
      mailbox_id: roles.drafts,
      subject: marker,
    });
    return items.find(
      (email: Result) => email.email_id === email_id && email.flags.draft,
    );
  });
  const updated = await call("pim_update_draft", {
    email_id,
    ...draft,
    text_body: "second",
  });
  draftId = updated.email_id;
  check(
    (await call("pim_get_email", { email_id: draftId })).body.text.includes(
      "second",
    ),
    "updated body",
  );
  await refused("NOT_FOUND", "pim_get_email", { email_id });
  const scratch = await call("pim_create_draft", {
    ...draft,
    subject: `${marker} scratch`,
  });
  await call("pim_delete_draft", { email_id: scratch.email_id });
  await refused("NOT_FOUND", "pim_get_email", { email_id: scratch.email_id });
});

/** The copy in Sent once the server has filed it there. */
const filedInSent = (subject: string) =>
  until(`${subject} filed in Sent`, async () => {
    const { items } = await call("pim_search_emails", {
      mailbox_id: roles.sent,
      subject,
    });
    return items[0];
  });

// Stalwart drops a delivered copy whose Message-ID the account already
// holds, so mail goes to a second account; the VM test checks its inbox.
let mailId = "";
await step("send", async () => {
  const sent = await call("pim_send_email", {
    to: [{ email: friend, name: "Friend" }],
    subject: `${marker} hello`,
    text_body: "Hello from the VM.\nSecond line.",
  });
  check(sent.submission_id, "submission");
  check(
    JSON.stringify(sent.recipients) ===
      JSON.stringify([{ email: friend, status: "queued" }]),
    "the recipient is queued",
  );
  const copy = await filedInSent(`${marker} hello`);
  check(
    copy.email_id === sent.email_id && !copy.flags.draft,
    "sent copy is no longer a draft",
  );
  mailId = copy.email_id;
  const email = await call("pim_get_email", { email_id: mailId });
  check(email.body.text.includes("Second line."), "body");
  check(
    email.from[0].email === self && email.to[0].email === friend,
    "addresses",
  );
  await refused("NOT_A_DRAFT", "pim_delete_draft", { email_id: mailId });
  const thread = await call("pim_get_thread", { thread_id: email.thread_id });
  check(
    thread.items.some((item: Result) => item.email_id === mailId),
    "thread",
  );
});

await step("a whole email", async () => {
  const lines = (count: number) =>
    Array.from({ length: count }, (_, n) => `line ${n} `.padEnd(70, "x"));
  const text = lines(4000);
  const html = [
    '<html><body style="color: #123456">',
    ...text.map((line) => `<p>${line} 가</p>`),
    "</body></html>",
  ].join("\n");
  const email_id = await importEmail(
    [
      `From: ${friend}`,
      `To: ${self}`,
      `Subject: ${marker} whole`,
      "MIME-Version: 1.0",
      "Content-Type: multipart/alternative; boundary=cut",
      "",
      "--cut",
      "Content-Type: text/plain",
      "",
      ...text,
      "--cut",
      "Content-Type: text/html; charset=utf-8",
      "",
      ...html.split("\n"),
      "--cut--",
      "",
    ].join("\r\n"),
    roles.inbox!,
  );
  const { body } = await call("pim_get_email", { email_id });
  check(
    body.text === text.join("\n") && !body.truncated && !("html" in body),
    `the whole text: ${body.text.length} characters`,
  );
  const both = await call("pim_get_email", { email_id, include_html: true });
  check(
    both.body.html === html && both.body.text === body.text,
    `the HTML as it is stored: ${both.body.html.length} characters`,
  );
  const limit = { max_body_bytes: 1000 };
  const cut = await call("pim_get_email", { email_id, ...limit });
  check(
    cut.body.truncated && cut.body.text.length <= 1000,
    "a limit cuts the text",
  );

  const huge = await importEmail(
    [
      `From: ${friend}`,
      `To: ${self}`,
      `Subject: ${marker} huge`,
      "",
      ...lines(118_000),
    ].join("\r\n"),
    roles.inbox!,
  );
  const { size, limit: most } = await refused(
    "RESULT_TOO_LARGE",
    "pim_get_email",
    { email_id: huge },
  );
  check(size > most && most < 16 * 1024 * 1024, `the size: ${size}`);
  await call("pim_get_email", { email_id: huge, ...limit });
});

await step("reply and send a draft", async () => {
  const reply = await call("pim_create_draft", {
    to: [{ email: friend }],
    text_body: "A follow-up.",
    reply_to_email_id: mailId,
  });
  const original = await call("pim_get_email", { email_id: mailId });
  const draft = await call("pim_get_email", { email_id: reply.email_id });
  check(draft.subject === `Re: ${marker} hello`, "reply subject");
  check(draft.in_reply_to[0] === original.message_id, "threaded");
  await call("pim_delete_draft", { email_id: reply.email_id });
  const sent = await call("pim_send_draft", { email_id: draftId });
  check(sent.email_id === draftId, "same email");
  const copy = await filedInSent(`${marker} draft`);
  check(copy.email_id === draftId && !copy.flags.draft, "draft filed in Sent");
});

await step("drafts of other clients", async () => {
  const original = await call("pim_get_email", { email_id: mailId });
  const subject = `Re: ${marker} hello`;
  const change = { to: [{ email: friend }], subject, text_body: "changed" };
  const upload = async (type: string, text: string) => {
    const { created } = await jmap("Blob/upload", {
      create: { file: { data: [{ "data:asText": text }], type } },
    });
    return created.file.id as string;
  };
  const store = async (email: Result, options: Result = {}) => {
    const answer = await jmap("Email/set", {
      ...options,
      create: {
        draft: {
          mailboxIds: { [roles.drafts!]: true },
          keywords: { $draft: true, $seen: true },
          from: [{ name: "Tester", email: self }],
          to: [{ email: friend }],
          subject,
          textBody: [{ partId: "text", type: "text/plain" }],
          bodyValues: {
            text: { value: "as written" },
            html: { value: "<p>as written</p>" },
          },
          ...email,
        },
      },
    });
    check(answer.created?.draft, `stored: ${JSON.stringify(answer)}`);
    return { email_id: answer.created.draft.id as string, answer };
  };

  const sender = { name: "Tester at work", email: `work-${self}` };
  const copied = { name: "Copied", email: `copied-${self}` };
  const hidden = { name: "Hidden", email: `hidden-${self}` };
  const reply = await store({
    mailboxIds: { [roles.drafts!]: true, [roles.inbox!]: true },
    keywords: {
      $draft: true,
      $flagged: true,
      "$label:work": true,
      later: true,
    },
    from: [sender],
    cc: [copied],
    bcc: [hidden],
    inReplyTo: [original.message_id],
    references: [original.message_id],
  });
  const before = await call("pim_get_email", { email_id: reply.email_id });
  check(before.thread_id === original.thread_id, "the draft is in the thread");
  const updated = await call("pim_update_draft", {
    email_id: reply.email_id,
    ...change,
  });
  check(updated.replaced === reply.email_id, "the old draft is named");
  await refused("NOT_FOUND", "pim_get_email", { email_id: reply.email_id });
  const after = await call("pim_get_email", { email_id: updated.email_id });
  check(after.body.text.trim() === "changed", "the text is new");
  for (const field of [
    "from",
    "cc",
    "bcc",
    "thread_id",
    "in_reply_to",
    "references",
    "mailbox_ids",
    "flags",
    "tags",
    "keywords",
  ])
    check(
      JSON.stringify(after[field]) === JSON.stringify(before[field]),
      `${field} stays: ${JSON.stringify([before[field], after[field]])}`,
    );
  const cleared = await call("pim_update_draft", {
    email_id: updated.email_id,
    ...change,
    cc: [],
  });
  const last = await call("pim_get_email", { email_id: cleared.email_id });
  check(
    last.cc.length === 0 && last.bcc[0]?.email === hidden.email,
    "an empty cc removes it",
  );
  await refused("IDENTITY_REQUIRED", "pim_send_draft", {
    email_id: cleared.email_id,
  });
  const loud = await store({
    from: [{ name: "Tester", email: self.toUpperCase() }],
    subject: `${marker} capitals`,
  });
  const sent = await call("pim_send_draft", { email_id: loud.email_id });
  check(sent.recipients[0].status === "queued", "sent without identity_id");

  const file = await upload("application/pdf", "%PDF-1.4 synthetic");
  const raw = await upload(
    "message/rfc822",
    [
      "Message-ID: <synthetic@client.example.org>",
      "Date: Tue, 01 Jan 2030 09:00:00 +0900",
      "MIME-Version: 1.0",
      `From: Tester <${self}>`,
      `Reply-To: Desk <desk-${self}>`,
      `To: ${friend}`,
      `Subject: ${subject}`,
      "Content-Type: text/plain; charset=UTF-8; format=flowed",
      "Content-Transfer-Encoding: 7bit",
      "",
      "as written",
      "",
    ].join("\r\n"),
  );
  const imported = await jmap("Email/import", {
    emails: {
      draft: {
        blobId: raw,
        mailboxIds: { [roles.drafts!]: true },
        keywords: { $draft: true, $seen: true },
      },
    },
  });
  const kept = {
    "an attachment": await store({
      attachments: [{ blobId: file, type: "application/pdf", name: "a.pdf" }],
    }),
    "an HTML part": await store({
      htmlBody: [{ partId: "html", type: "text/html" }],
    }),
    "only an HTML part": await store({
      textBody: undefined,
      htmlBody: [{ partId: "html", type: "text/html" }],
    }),
    "a priority": await store({ "header:X-Priority:asText": "1 (Highest)" }),
    "a reply address": { email_id: imported.created.draft.id as string },
  };
  for (const [what, { email_id }] of Object.entries(kept)) {
    const properties = ["headers", "bodyStructure"];
    const read = async () =>
      JSON.stringify(
        (await jmap("Email/get", { ids: [email_id], properties })).list,
      );
    const stored = await read();
    await refused("DRAFT_CONTENT_REFUSED", "pim_update_draft", {
      email_id,
      ...change,
    });
    check((await read()) === stored, `the draft with ${what} is unchanged`);
  }

  const attached = kept["an attachment"]!.email_id;
  await until("the attachment in the search index", async () => {
    const { items } = await call("pim_search_emails", {
      mailbox_id: roles.drafts,
      subject: marker,
    });
    return items.find(
      (email: Result) => email.email_id === attached && email.has_attachment,
    );
  });
  const filter = { hasAttachment: true };
  check(
    !(await jmap("Email/query", { filter })).ids.includes(attached),
    "Stalwart 0.15 does not find a PDF by hasAttachment",
  );

  const marked = await store({
    "header:User-Agent:asText": "Synthetic/1.0",
    "header:X-Bulwark-Signature:asText": "end",
  });
  await call("pim_update_draft", { email_id: marked.email_id, ...change });
  await refused("NOT_FOUND", "pim_get_email", { email_id: marked.email_id });

  const { state } = await jmap("Email/get", { ids: [], properties: ["id"] });
  const { email_id, answer } = await store({}, { ifInState: state });
  const destroy = { destroy: [email_id] };
  const stale = await jmap("Email/set", { ...destroy, ifInState: state });
  check(stale.type === "stateMismatch", "an old state changes nothing");
  const fresh = { ...destroy, ifInState: answer.newState };
  check(
    (await jmap("Email/set", fresh)).destroyed?.[0] === email_id,
    "the state after a store fits the delete",
  );
});

await step("refused recipients", async () => {
  if (!nobody) return;
  const inDrafts = async (email_id: string) => {
    const email = await call("pim_get_email", { email_id });
    check(
      email.mailbox_ids.join() === roles.drafts && email.flags.draft,
      "a refused email is a draft in Drafts only",
    );
  };
  const mail = { subject: `${marker} refused`, text_body: "Hello?" };
  const everyone = await refused("RECIPIENTS_REFUSED", "pim_send_email", {
    ...mail,
    to: [{ email: nobody }],
  });
  const [only] = everyone.recipients;
  check(
    everyone.recipients.length === 1 &&
      only.email === nobody &&
      only.status === "refused" &&
      only.smtp_reply.startsWith("550 "),
    "the refused recipient and the SMTP reply",
  );
  await inDrafts(everyone.email_id);
  const again = await refused("RECIPIENTS_REFUSED", "pim_send_draft", {
    email_id: everyone.email_id,
  });
  check(again.email_id === everyone.email_id, "the same draft");
  await inDrafts(everyone.email_id);
  await call("pim_delete_draft", { email_id: everyone.email_id });

  const invalid = await refused("RECIPIENTS_REFUSED", "pim_send_email", {
    ...mail,
    to: [{ email: "somebody@host.invalid" }],
  });
  check(
    JSON.stringify(invalid.recipients) ===
      JSON.stringify([{ email: "somebody@host.invalid", status: "refused" }]),
    "an address that Stalwart drops",
  );
  await inDrafts(invalid.email_id);
  await call("pim_delete_draft", { email_id: invalid.email_id });

  const shouted = friend.toUpperCase();
  const mixed = await call("pim_create_draft", {
    ...mail,
    subject: `${marker} partly refused`,
    to: [{ email: shouted }],
    cc: [{ email: nobody }],
    bcc: [{ email: "somebody@host.invalid" }],
  });
  const some = await call("pim_send_draft", { email_id: mixed.email_id });
  check(
    JSON.stringify(
      some.recipients.map((person: Result) => [person.email, person.status]),
    ) ===
      JSON.stringify([
        [shouted, "queued"],
        [nobody, "refused"],
        ["somebody@host.invalid", "refused"],
      ]),
    "one queued and two refused",
  );
  const copy = await call("pim_get_email", { email_id: some.email_id });
  check(
    copy.mailbox_ids.join() === roles.sent && !copy.flags.draft,
    "a partly refused email is in Sent",
  );
});

await step("flags and tags", async () => {
  await call("pim_set_email_flags", {
    email_ids: [mailId],
    seen: false,
    flagged: true,
    add_tags: ["work"],
  });
  const tagged = await call("pim_search_emails", {
    tag: "work",
    unread: true,
    flagged: true,
  });
  check(
    tagged.items.some((email: Result) => email.email_id === mailId),
    "found by tag and flags",
  );
  const email = await call("pim_get_email", { email_id: mailId });
  check(
    email.tags.includes("work") && email.flags.flagged && !email.flags.seen,
    "flags read back",
  );
  await call("pim_set_email_flags", {
    email_ids: [mailId],
    seen: true,
    remove_tags: ["work"],
  });
  check(
    (await call("pim_get_email", { email_id: mailId })).tags.length === 0,
    "tag removed",
  );
  const tags = async () =>
    (await call("pim_get_email", { email_id: mailId })).tags.join();
  const tag = (change: Record<string, string[]>) =>
    call("pim_set_email_flags", { email_ids: [mailId], ...change });
  await tag({ add_tags: ["work", "work/urgent"] });
  check((await tags()) === "work,work/urgent", `with a slash: ${await tags()}`);
  await tag({ remove_tags: ["work/urgent"] });
  check((await tags()) === "work", `only that tag removed: ${await tags()}`);
  await tag({ remove_tags: ["work"] });
});

/** Stores a message as another client would and returns its ID. */
async function importMail({
  mailboxes,
  keywords = [],
  received,
  message_id = crypto.randomUUID(),
  headers,
  body,
}: Result): Promise<string> {
  const text = [
    ...headers,
    `Message-ID: <${message_id}@client.example.org>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: 8bit",
    "",
    `${body} ${marker}`,
    "",
  ].join("\r\n");
  const { created } = await jmap("Blob/upload", {
    create: {
      raw: { data: [{ "data:asText": text }], type: "message/rfc822" },
    },
  });
  const all = (keys: string[]) =>
    Object.fromEntries(keys.map((key) => [key, true]));
  const answer = await jmap("Email/import", {
    emails: {
      mail: {
        blobId: created.raw.id,
        mailboxIds: all(mailboxes),
        keywords: all(keywords),
        receivedAt: received,
      },
    },
  });
  check(answer.created?.mail, `imported: ${JSON.stringify(answer)}`);
  return answer.created.mail.id;
}
const english =
  "We should talk about the plan before the end of the week because the customers are waiting for an answer from our team. ";
const korean =
  "내일 오전에 회의를 합니다. 자료는 다음 주에 다시 정리해서 보내 드리겠습니다. 감사합니다. ";

await step("words in mail of any language", async () => {
  const { mailbox_id } = await call("pim_create_mailbox", {
    name: `${marker} words`,
  });
  const mail = { mailboxes: [mailbox_id], received: "2030-01-01T00:00:00Z" };
  const ids = [
    await importMail({
      ...mail,
      headers: ["Subject: invoices"],
      body: `${english.repeat(3)} Two invoices.`,
    }),
    await importMail({
      ...mail,
      headers: ["Subject: invoice =?UTF-8?B?7ZqM7J2Y66W8?="],
      body: `${korean.repeat(3)} invoice`,
    }),
  ].sort();
  const found = async (filter: Record<string, string>) =>
    (await call("pim_search_emails", { mailbox_id, ...filter })).items
      .map((email: Result) => email.email_id)
      .sort()
      .join();
  await until("both in the search index", async () =>
    (await found({ text: marker })) === ids.join() ? true : undefined,
  );
  for (const filter of [{ text: "invoice" }, { subject: "invoice" }] as Record<
    string,
    string
  >[])
    check(
      (await found(filter)) === ids.join(),
      `an English word in Korean mail: ${JSON.stringify(filter)}`,
    );
  check(
    (await found({ subject: "회의를" })) ===
      (await found({ text: "감사합니다" })),
    "a Korean word",
  );
  const raw = await jmap("Email/query", {
    filter: {
      operator: "AND",
      conditions: [{ inMailbox: mailbox_id }, { text: "invoice" }],
    },
  });
  check(
    raw.ids.length === 1,
    "Stalwart 0.15 looks for a word in one language only",
  );

  const subject = (text: string) =>
    `Subject: =?UTF-8?B?${Buffer.from(text).toString("base64")}?=`;
  const add = async (text: string, body: string, headers: string[] = []) => {
    const id = await importMail({
      ...mail,
      headers: [subject(text), ...headers],
      body,
    });
    ids.push(id);
    return id;
  };
  const audits = [
    await add("IT audit 결과", korean.repeat(3)),
    await add("회계 audit 결과", korean.repeat(3)),
    await add("The IT audit report", english.repeat(3)),
    await add("The accounting audit report", english.repeat(3)),
  ];
  const noticed = [
    await add("[Notice] elevator works", english.repeat(3)),
    await add("[공지] 승강기 점검", korean.repeat(3)),
    await add("elevator [Notice] again", english.repeat(3)),
  ];
  const support = await add("Maintenance", english.repeat(3), [
    "From: IT Support <support@example.org>",
  ]);
  const long = await add("history", `rollout ${english.repeat(6000)} rollback`);
  await until("the rest in the search index", async () =>
    (await found({ subject: "history" })) === long &&
    (await found({ subject: "maintenance" })) === support &&
    (await found({ subject: "audit" })) === audits.toSorted().join() &&
    (await found({ subject: "승강기" })) === noticed[1] &&
    (await found({ subject: "elevator" })) ===
      [noticed[0], noticed[2]].toSorted().join()
      ? true
      : undefined,
  );
  for (const filter of [
    { subject: "Notice" },
    { subject: "[Notice]" },
    { text: "Notice" },
  ])
    check(
      (await found(filter)) === noticed[2],
      `Stalwart 0.15 leaves [Notice] at the start of a subject out: ${JSON.stringify(filter)}`,
    );
  check(
    (await found({ subject: "공지" })) + (await found({ text: "공지" })) === "",
    "Stalwart 0.15 leaves [공지] at the start of a subject out",
  );
  check(
    (await found({ subject: "IT audit" })) === audits.toSorted().join(),
    "beside another word, IT is ignored",
  );
  check(
    (await found({ subject: "IT" })) === audits[0],
    "alone, IT finds only mail that is not in English",
  );
  check(
    (await found({ text: "IT" })) === [audits[0], support].toSorted().join(),
    "in any field, IT also finds the name of a sender",
  );
  check(
    (await found({ subject: "회계 audit" })) === audits[1],
    "a word that is not a common English one counts",
  );
  check(
    (await found({ body: "rollout" })) === long &&
      (await found({ body: "rollback" })) === "",
    "Stalwart 0.15 finds no word after the first 650,000 bytes",
  );
  await call("pim_trash_emails", { email_ids: ids });
  await call("pim_destroy_emails", { email_ids: ids });
  await call("pim_delete_mailbox", { mailbox_id });
});

await step("search order and filters", async () => {
  const box = async (name: string) =>
    (await call("pim_create_mailbox", { name: `${marker} ${name}` }))
      .mailbox_id as string;
  const [here, there] = [await box("here"), await box("there")];
  const names: Record<string, string> = {};
  const add = async (name: string, mail: Result) => {
    names[await importMail({ mailboxes: [here], ...mail })] = name;
  };
  await add("A", {
    received: "2030-02-01T00:00:00Z",
    headers: [
      "Date: Thu, 03 Jan 2030 09:00:00 +0000",
      "From: Ada <zoe@example.org>",
      "To: Zed <a@example.org>",
      "Subject: Re: Banana",
    ],
    body: `${english.repeat(6)} invoice`,
  });
  await add("B", {
    received: "2030-02-03T00:00:00Z",
    headers: [
      "From: Bea@example.org",
      "To: Yan@example.org",
      "Subject: [Zoo] Apple invoice",
    ],
    body: english.repeat(9),
  });
  await add("C", {
    mailboxes: [here, there],
    keywords: ["$forwarded", "Custom", "검토 중"],
    received: "2030-02-02T00:00:00Z",
    headers: [
      "Date: Tue, 01 Jan 2030 09:00:00 +0000",
      "From: Dora <ann@example.org>",
      "Subject: Cherry",
    ],
    body: "invoice",
  });
  await add("D", {
    received: "2030-02-04T00:00:00Z",
    headers: [
      "Date: Wed, 02 Jan 2030 09:00:00 +0000",
      "From: Carol <zed@example.org>",
      "To: Bob@example.org",
      "Cc: Dana Copy <dana@copies.example.org>",
      "Bcc: Hidden Reader <reader@example.org>",
      "Subject: Fwd: Damson",
    ],
    body: `${korean.repeat(4)} invoice`,
  });
  await add("E", {
    mailboxes: [there],
    received: "2030-02-02T12:00:00Z",
    headers: [
      "Date: Fri, 04 Jan 2030 09:00:00 +0000",
      "From: Ada <zoe@example.org>",
      "To: Xia <b@example.org>",
    ],
    body: english,
  });

  const named = (items: Result[]) =>
    items.flatMap(({ email_id }) => names[email_id] ?? []).join("");
  const found = async (input: Result) =>
    named((await call("pim_search_emails", { limit: 100, ...input })).items);
  const expectFound = async (input: Result, wanted: string) => {
    const got = await found(input);
    check(got === wanted, `${JSON.stringify(input)}: ${got}, not ${wanted}`);
  };
  await until("all five in the search index", async () =>
    (await found({ text: marker })).length === 5 ? true : undefined,
  );

  await expectFound({}, "DBECA");
  for (const [sort, asc, desc] of [
    ["received", "ACEBD", "DBECA"],
    ["sent", "CDAEB", "BEADC"],
    ["size", "CEDAB", "BADEC"],
    ["from", "EABDC", "CDBEA"],
    ["to", "DEBAC", "CABED"],
    ["subject", "BACDE", "EDCAB"],
  ] as const) {
    await expectFound({ sort, order: "asc" }, asc);
    await expectFound({ sort }, desc);
    await expectFound(
      { sort, order: "asc", mailbox_id: here },
      asc.replace("E", ""),
    );
  }

  const first = { mailbox_id: here, sort: "from", order: "asc", limit: 3 };
  const page = await call("pim_search_emails", first);
  const cursor = page.next_cursor;
  const rest = await call("pim_search_emails", { ...first, cursor });
  check(
    page.total === 4 &&
      named([...page.items, ...rest.items]) === "ABDC" &&
      rest.next_cursor === null,
    "pages keep the order",
  );
  await refused("CURSOR_INVALID", "pim_search_emails", {
    ...first,
    order: "desc",
    cursor,
  });

  const [id] = Object.entries(names).find(([, name]) => name === "D")!;
  const { size } = await call("pim_get_email", { email_id: id });
  for (const [input, wanted] of [
    [{ cc: "Dana" }, "D"],
    [{ cc: "dana@copies.example.org" }, "D"],
    [{ bcc: "reader@example.org" }, "D"],
    [{ to: "Dana" }, ""],
    [{ body: "invoice" }, "DCA"],
    [{ min_size: size }, "DBA"],
    [{ max_size: size }, "EC"],
    [{ min_size: size, max_size: size + 1 }, "D"],
    [{ keyword: "$forwarded" }, "C"],
    [{ keyword: "Custom" }, "C"],
    [{ keyword: "custom" }, ""],
    [{ keyword: "검토 중" }, "C"],
    [{ not_in_mailbox_id: there }, "DBA"],
    [{ mailbox_id: here, not_in_mailbox_id: there }, "DBA"],
    [{ not_in_mailbox_id: there, body: "invoice" }, "DA"],
    [
      {
        not_in_mailbox_id: there,
        mailbox_id: here,
        text: "invoice",
        min_size: size + 1,
        unread: true,
        sort: "size",
        order: "asc",
      },
      "AB",
    ],
  ] as [Result, string][])
    await expectFound(input, wanted);
  await refused("NOT_FOUND", "pim_search_emails", {
    not_in_mailbox_id: "zzzz",
  });
  const others = await jmap("Email/query", {
    filter: { inMailboxOtherThan: [there] },
  });
  check(
    !others.ids.some((id: string) => names[id] === "C"),
    "inMailboxOtherThan of Stalwart 0.15 leaves out mail that is elsewhere too",
  );
  const huge = await jmap("Email/query", { filter: { minSize: 3e9 } });
  check(huge.ids.length >= 5, "Stalwart 0.15 finds all mail above 3 GB");

  const several = await box("several");
  for (const [name, received, second] of [
    ["F", "2030-02-05T00:00:00Z", "Amy <amy@example.org>"],
    ["G", "2030-02-06T00:00:00Z", "Zoe <zoe@example.org>"],
  ] as const)
    await add(name, {
      mailboxes: [several],
      received,
      headers: [`To: Ada <ada@example.org>, ${second}`, "Subject: several"],
      body: english,
    });
  await until("both in the search index", async () =>
    (await found({ mailbox_id: several, text: marker })).length === 2
      ? true
      : undefined,
  );
  await expectFound({ mailbox_id: several, sort: "to", order: "asc" }, "FG");

  const email_ids = Object.keys(names);
  await call("pim_trash_emails", { email_ids });
  await call("pim_destroy_emails", { email_ids });
  for (const mailbox_id of [here, there, several])
    await call("pim_delete_mailbox", { mailbox_id });
});

await step("mailboxes and filing", async () => {
  const { mailbox_id } = await call("pim_create_mailbox", {
    name: `${marker} folder`,
    parent_id: roles.inbox,
  });
  await call("pim_add_emails_to_mailbox", {
    email_ids: [mailId],
    mailbox_id,
  });
  let email = await call("pim_get_email", { email_id: mailId });
  check(
    email.mailbox_ids.includes(mailbox_id) &&
      email.mailbox_ids.includes(roles.sent),
    "in both",
  );
  for (const role of ["trash", "junk"])
    await refused("TRASH_REFUSED", "pim_add_emails_to_mailbox", {
      email_ids: [mailId],
      mailbox_id: roles[role],
    });
  await call("pim_remove_emails_from_mailbox", {
    email_ids: [mailId],
    mailbox_id,
  });
  await call("pim_move_emails", { email_ids: [mailId], mailbox_id });
  email = await call("pim_get_email", { email_id: mailId });
  check(
    email.mailbox_ids.length === 1 && email.mailbox_ids[0] === mailbox_id,
    "moved",
  );
  await call("pim_update_mailbox", {
    mailbox_id,
    name: `${marker} renamed`,
    parent_id: null,
  });
  const renamed = (await call("pim_list_mailboxes")).items.find(
    (box: Result) => box.mailbox_id === mailbox_id,
  );
  check(
    renamed.name === `${marker} renamed` && renamed.parent_id === null,
    "renamed",
  );
  await refused("MAILBOX_NOT_EMPTY", "pim_delete_mailbox", { mailbox_id });
  await call("pim_move_emails", {
    email_ids: [mailId],
    mailbox_id: roles.sent,
  });
  await call("pim_delete_mailbox", { mailbox_id });
});

await step("IDs of something else", async () => {
  const box = async (name: string) =>
    (await call("pim_create_mailbox", { name: `${marker} ${name}` }))
      .mailbox_id as string;
  const [here, there] = [await box("named"), await box("other")];
  const mail = {
    mailboxes: [here],
    received: "2030-01-01T00:00:00Z",
    body: "",
  };
  const email_id = await importMail({ ...mail, headers: ["Subject: first"] });
  const { thread_id } = await call("pim_get_email", { email_id });
  const read = async (id: string) =>
    (
      await jmap("Email/get", {
        ids: [id],
        properties: ["subject", "mailboxIds", "keywords"],
      })
    ).list[0];
  const { id, subject } = await read(thread_id);
  check(
    id === thread_id && subject === "first",
    "Stalwart 0.15 answers with an email for the ID of a thread",
  );
  const acted: string[] = [];
  const tryEach = async (calls: [string, Result][]) => {
    for (const [name, args] of calls) {
      const code = await call(name, args).then(
        () => "done",
        (error: unknown) => {
          if (error instanceof ToolError) return error.code;
          throw error;
        },
      );
      if (code !== "NOT_FOUND")
        acted.push(`${name}(${Object.keys(args)}): ${code}`);
    }
  };
  /** An ID whose lower 32 bits are those of the given mailbox. */
  const like = (mailbox: string) => `b${mailbox.padStart(7, "a")}`;
  const before = JSON.stringify(await read(email_id));
  const letter = { to: [{ email: friend }], text_body: "x" };
  await tryEach([
    ["pim_get_email", { email_id: thread_id }],
    ["pim_get_thread", { thread_id: email_id }],
    ["pim_search_emails", { mailbox_id: like(here) }],
    ["pim_search_emails", { not_in_mailbox_id: like(here) }],
    ["pim_set_email_flags", { email_ids: [thread_id], flagged: true }],
    [
      "pim_add_emails_to_mailbox",
      { email_ids: [thread_id], mailbox_id: there },
    ],
    [
      "pim_remove_emails_from_mailbox",
      { email_ids: [thread_id], mailbox_id: there },
    ],
    ["pim_move_emails", { email_ids: [thread_id], mailbox_id: there }],
    ["pim_trash_emails", { email_ids: [thread_id] }],
    ["pim_create_draft", { ...letter, reply_to_email_id: thread_id }],
    ["pim_send_email", { ...letter, reply_to_email_id: thread_id }],
    ["pim_update_draft", { ...letter, email_id: thread_id, subject: "x" }],
    ["pim_delete_draft", { email_id: thread_id }],
    ["pim_send_draft", { email_id: thread_id }],
    [
      "pim_add_emails_to_mailbox",
      { mailbox_id: like(there), email_ids: [email_id] },
    ],
    [
      "pim_remove_emails_from_mailbox",
      { mailbox_id: like(there), email_ids: [email_id] },
    ],
    ["pim_move_emails", { mailbox_id: like(there), email_ids: [email_id] }],
    ["pim_create_mailbox", { parent_id: like(here), name: "child" }],
    ["pim_update_mailbox", { parent_id: like(here), mailbox_id: there }],
    ["pim_update_mailbox", { mailbox_id: like(there), name: "other" }],
    ["pim_delete_mailbox", { mailbox_id: like(there) }],
  ]);
  if (JSON.stringify(await read(email_id)) !== before)
    acted.push("the email changed");
  await refused("INVALID_REQUEST", "pim_create_mailbox", {
    parent_id: "zzzz",
    name: "child",
  });
  await call("pim_trash_emails", { email_ids: [email_id] });
  await tryEach([["pim_destroy_emails", { email_ids: [thread_id] }]]);
  check(acted.length === 0, `acted on something else: ${acted.join("; ")}`);
  const destroyed = await call("pim_destroy_emails", {
    email_ids: [thread_id, email_id],
  });
  check(
    destroyed.destroyed.join() === email_id &&
      destroyed.failed[0].id === thread_id,
    "only the named email is destroyed",
  );

  const joined = (name: string, ...headers: string[]) =>
    importMail({
      ...mail,
      message_id: `${marker}-${name}`,
      headers: ["Subject: joined", ...headers],
    });
  const roots = [await joined("one"), await joined("two")];
  const references = ["one", "two"]
    .map((name) => `<${marker}-${name}@client.example.org>`)
    .join(" ");
  await joined("three", `References: ${references}`);
  const ids = await until("the conversations to be joined", async () => {
    const { ids } = await jmap("Email/query", { filter: { inMailbox: here } });
    return roots.some((root) => !ids.includes(root)) ? ids : undefined;
  });
  const old = roots.find((root) => !ids.includes(root))!;
  await refused("NOT_FOUND", "pim_trash_emails", { email_ids: [old] });
  await call("pim_trash_emails", { email_ids: ids });
  await call("pim_destroy_emails", { email_ids: ids });
  for (const mailbox_id of [here, there])
    await call("pim_delete_mailbox", { mailbox_id });
});

await step("trash and destroy", async () => {
  await refused("NOT_IN_TRASH", "pim_destroy_emails", {
    email_ids: [mailId],
  });
  await call("pim_trash_emails", { email_ids: [mailId] });
  await call("pim_destroy_emails", { email_ids: [mailId] });
  await refused("NOT_FOUND", "pim_get_email", { email_id: mailId });
});

await step("sieve", async () => {
  const script = `require ["fileinto"];\nif header :contains "subject" "${marker}-filter" { fileinto "Junk"; }\n`;
  const before = await call("pim_list_sieve_scripts");
  const verdict = await call("pim_validate_sieve_script", { content: script });
  check(verdict.valid, `valid script: ${verdict.error}`);
  const invalid = await call("pim_validate_sieve_script", {
    content: "this is not sieve",
  });
  check(!invalid.valid && invalid.error, "invalid script explained");
  check(
    JSON.stringify(await call("pim_list_sieve_scripts")) ===
      JSON.stringify(before),
    "checking a script stores none",
  );
  await refused("INVALID_REQUEST", "pim_save_sieve_script", {
    name: "broken",
    content: "this is not sieve",
  });
  const { script_id } = await call("pim_save_sieve_script", {
    name: marker,
    content: "keep;\n",
  });
  const active = async () =>
    (await call("pim_list_sieve_scripts")).items
      .filter((entry: Result) => entry.active)
      .map((entry: Result) => entry.script_id);
  check((await active()).length === 0, "saving activates nothing");
  await call("pim_save_sieve_script", {
    script_id,
    name: marker,
    content: script,
  });
  await call("pim_activate_sieve_script", { script_id });
  check((await active()).join() === script_id, "active");
  await refused("SCRIPT_ACTIVE", "pim_save_sieve_script", {
    script_id,
    name: marker,
    content: "discard;\n",
  });
  check(
    (await call("pim_get_sieve_script", { script_id })).content === script,
    "the active script is unchanged",
  );
  await refused("WRITE_REJECTED", "pim_delete_sieve_script", { script_id });
  check(
    (await call("pim_activate_sieve_script", { script_id: null }))
      .active_script_id === null,
    "deactivated",
  );
  await call("pim_delete_sieve_script", { script_id });
});

await step("vacation", async () => {
  await call("pim_set_vacation", {
    enabled: false,
    to_date: null,
    subject: null,
    text_body: null,
  });
  await refused("VACATION_TEXT_REQUIRED", "pim_set_vacation", {
    enabled: true,
  });
  const set = await call("pim_set_vacation", {
    enabled: true,
    to_date: "2030-01-01T00:00:00Z",
    subject: "Away",
    text_body: "Back later",
  });
  check(
    set.enabled &&
      set.subject === "Away" &&
      set.to_date?.startsWith("2030-01-01"),
    "set",
  );
  const changed = await call("pim_set_vacation", {
    text_body: "Please include your number",
  });
  check(
    changed.enabled && changed.subject === "Away",
    "stays on when only the text changes",
  );
  const read = await call("pim_get_vacation");
  check(
    read.enabled && read.text_body === "Please include your number",
    "read back",
  );
  const longest = { subject: "가".repeat(170), text_body: "가".repeat(682) };
  check(
    (await call("pim_set_vacation", longest)).text_body === longest.text_body,
    "the longest subject and text are accepted",
  );
  check(
    !(await call("pim_set_vacation", { enabled: false })).enabled,
    "disabled",
  );
});

await step("the active script", async () => {
  const scripts = async () =>
    (await call("pim_list_sieve_scripts")).items as Result[];
  const active = async () =>
    (await scripts())
      .filter((entry) => entry.active)
      .map((entry) => entry.script_id)
      .join();
  const reply = (await scripts()).find((entry) => entry.vacation_reply);
  check(reply && !reply.active, "the reply's script is marked");
  const { script_id } = await call("pim_save_sieve_script", {
    name: `${marker} filter`,
    content: "keep;\n",
  });
  const started = await call("pim_activate_sieve_script", { script_id });
  check(started.stopped_script_id === null, "nothing stopped");
  check(
    (await call("pim_set_vacation", { subject: "Away" })).stopped_script_id ===
      null && (await active()) === script_id,
    "changing a reply that is off leaves the filter on",
  );

  const on = await call("pim_set_vacation", {
    enabled: true,
    text_body: "Please include your number",
  });
  check(
    on.enabled && on.stopped_script_id === script_id,
    "the reply names the filter that it stopped",
  );
  check((await active()) === reply.script_id, "the reply is active");
  for (const [name, args] of [
    ["pim_activate_sieve_script", {}],
    ["pim_delete_sieve_script", {}],
    ["pim_save_sieve_script", { name: marker, content: "keep;\n" }],
  ] as const)
    await refused("VACATION_SCRIPT", name, {
      script_id: reply.script_id,
      ...args,
    });
  await call("pim_save_sieve_script", {
    script_id,
    name: `${marker} filter`,
    content: "keep;\nkeep;\n",
  });

  const back = await call("pim_activate_sieve_script", { script_id });
  check(
    back.vacation_reply_stopped && back.stopped_script_id === reply.script_id,
    "activation says that the reply stopped",
  );
  check(!(await call("pim_get_vacation")).enabled, "the reply is off");
  await call("pim_set_vacation", { enabled: true });
  await call("pim_set_vacation", { enabled: false });
  check((await active()) === "", "the filter does not come back");
  await call("pim_set_vacation", { enabled: true });
  const none = await call("pim_activate_sieve_script", { script_id: null });
  check(
    none.vacation_reply_stopped && (await active()) === "",
    "deactivation says that the reply stopped",
  );

  const outer = await call("pim_save_sieve_script", {
    name: `${marker} outer`,
    content: `require ["include"];\ninclude :personal "${marker} filter";\n`,
  });
  await call("pim_activate_sieve_script", { script_id: outer.script_id });
  const save = { name: `${marker} filter`, content: "discard;\n" };
  await refused("SCRIPT_INCLUDES", "pim_save_sieve_script", {
    script_id,
    ...save,
  });
  await refused("SCRIPT_INCLUDES", "pim_save_sieve_script", {
    ...save,
    name: `${marker} new`,
  });
  await refused("SCRIPT_INCLUDES", "pim_delete_sieve_script", { script_id });
  check(
    (await call("pim_get_sieve_script", { script_id })).content ===
      "keep;\nkeep;\n",
    "the included script is unchanged",
  );
  const stopped = await call("pim_activate_sieve_script", { script_id: null });
  check(
    stopped.stopped_script_id === outer.script_id &&
      !stopped.vacation_reply_stopped,
    "deactivation names the filter that stopped",
  );
  await call("pim_save_sieve_script", { script_id, ...save });
  await call("pim_delete_sieve_script", { script_id });
  await call("pim_delete_sieve_script", { script_id: outer.script_id });
});

await step("calendar", async () => {
  const calendars = (await call("pim_list_calendars")).items;
  check(calendars.length, "a calendar");
  const calendar_id = calendars[0].calendar_id;
  const { event_id } = await call("pim_create_event", {
    calendar_id,
    title: `${marker} meeting`,
    start: "2030-03-04T09:30:00",
    time_zone: "Asia/Seoul",
    duration: "PT1H",
    location: "Room 1",
  });
  const range = {
    after: "2030-03-01T00:00:00Z",
    before: "2030-03-08T00:00:00Z",
  };
  const byRange = await call("pim_search_events", range);
  const listed = byRange.items.find(
    (event: Result) => event.title === `${marker} meeting`,
  );
  check(
    listed && listed.utc_start?.startsWith("2030-03-04T00:30:00"),
    `found by range with UTC start: ${JSON.stringify(byRange.items.map((e: Result) => [e.start, e.utc_start]))}`,
  );
  // Text search reads Stalwart's search index, which is written after the event.
  await until("event in the search index", async () => {
    const { items } = await call("pim_search_events", {
      ...range,
      text: marker,
    });
    return items.length ? true : undefined;
  });
  const event = await call("pim_get_event", { event_id });
  check(
    event.locations[0] === "Room 1" && event.participants.length === 0,
    "details",
  );
  await call("pim_update_event", {
    event_id,
    title: `${marker} moved`,
    location: null,
  });
  check(
    (await call("pim_get_event", { event_id })).title === `${marker} moved`,
    "updated",
  );
  const day = await call("pim_create_event", {
    calendar_id,
    title: `${marker} trip`,
    start: "2030-03-05T00:00:00",
    duration: "P2D",
    all_day: true,
  });
  check(
    (await call("pim_get_event", { event_id: day.event_id })).all_day,
    "all day",
  );
  await call("pim_delete_event", { event_id: day.event_id });
  await call("pim_delete_event", { event_id });
  await refused("NOT_FOUND", "pim_get_event", { event_id });
});

await step("events of other clients", async () => {
  const range = {
    after: "2030-04-01T00:00:00Z",
    before: "2030-04-30T00:00:00Z",
  };
  const listed = async (name: string) =>
    (await call("pim_search_events", range)).items.filter(
      (event: Result) => event.title === `${marker} ${name}`,
    );
  const stored: string[] = [];
  const store = async (name: string, ...components: string[][]) => {
    stored.push(`${marker}-${name}`);
    const lines = components.flatMap(([kind, ...properties]) => [
      `BEGIN:${kind}`,
      `UID:${marker}-${name}`,
      "DTSTAMP:20300101T000000Z",
      `SUMMARY:${marker} ${name}`,
      ...properties,
      `END:${kind}`,
    ]);
    await caldav(
      `${marker}-${name}`,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//pim-mcp//vm//EN",
        ...lines,
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
  };
  const hour = (day: string) => [
    `DTSTART:${day}T010000Z`,
    `DTEND:${day}T020000Z`,
  ];

  const calendar_id = (await call("pim_list_calendars")).items[0].calendar_id;
  await call("pim_create_event", {
    calendar_id,
    title: `${marker} single`,
    start: "2030-04-02T09:30:00",
    time_zone: "Asia/Seoul",
    duration: "PT1H",
  });
  const [single] = await listed("single");
  await call("pim_update_event", {
    event_id: single.event_id,
    title: `${marker} renamed`,
  });
  check((await listed("renamed")).length === 1, "changed by the ID it found");
  await refused("ALL_DAY_REFUSED", "pim_update_event", {
    event_id: single.event_id,
    all_day: true,
  });
  await call("pim_update_event", {
    event_id: single.event_id,
    all_day: true,
    start: "2030-04-02T00:00:00",
    duration: "P1D",
  });
  check(
    (await call("pim_get_event", { event_id: single.event_id })).all_day,
    "made all-day",
  );
  await refused("ALL_DAY_REFUSED", "pim_update_event", {
    event_id: single.event_id,
    duration: "PT1H",
  });
  await call("pim_delete_event", { event_id: single.event_id });
  check((await listed("renamed")).length === 0, "deleted by the ID it found");

  await store("weekly", [
    "VEVENT",
    ...hour("20300403"),
    "RRULE:FREQ=WEEKLY;COUNT=3",
  ]);
  const weekly = await listed("weekly");
  check(weekly.length === 3, "every occurrence listed");
  const second = await call("pim_get_event", { event_id: weekly[1].event_id });
  check(
    second.start === "2030-04-10T01:00:00" &&
      second.recurrence_rules[0]?.frequency === "weekly" &&
      second.recurrence_rules[0]?.count === 3,
    `the rule of an occurrence: ${JSON.stringify(second.recurrence_rules)}`,
  );
  await store("dates", [
    "VEVENT",
    ...hour("20300403"),
    "RDATE:20300405T010000Z",
  ]);
  const dates = await listed("dates");
  check(dates.length === 2, "both dates listed");
  for (const { event_id } of [...weekly, ...dates]) {
    await refused("OCCURRENCE_REFUSED", "pim_update_event", {
      event_id,
      title: "x",
    });
    await refused("OCCURRENCE_REFUSED", "pim_delete_event", { event_id });
  }
  await call("pim_update_event", {
    event_id: second.base_event_id,
    title: `${marker} series`,
  });
  check((await listed("series")).length === 3, "the whole series changed");
  await call("pim_delete_event", { event_id: second.base_event_id });
  check((await listed("series")).length === 0, "the whole series deleted");

  await store("cancelled", [
    "VEVENT",
    ...hour("20300403"),
    "RRULE:FREQ=WEEKLY;COUNT=3",
    "EXDATE:20300410T010000Z",
  ]);
  const starts = async () =>
    (await listed("cancelled")).map((event: Result) => event.start).join();
  const before = await starts();
  check(before === "2030-04-03T01:00:00,2030-04-17T01:00:00", before);
  const [{ base_event_id: cancelled }] = await listed("cancelled");
  for (const change of [
    { start: "2030-04-03T02:00:00" },
    { time_zone: "Asia/Seoul" },
  ])
    await refused("EXCEPTIONS_REFUSED", "pim_update_event", {
      event_id: cancelled,
      ...change,
    });
  check((await starts()) === before, "the series stays where it was");
  await jmap("CalendarEvent/set", {
    update: { [cancelled]: { start: "2030-04-03T02:00:00" } },
  });
  const moved = await starts();
  check(
    moved === "2030-04-03T02:00:00,2030-04-10T02:00:00,2030-04-17T02:00:00",
    `Stalwart 0.15 brings a cancelled date back when a series moves: ${moved}`,
  );

  const people = [
    "ORGANIZER;CN=Boss:mailto:boss@example.com",
    "ATTENDEE;CN=Ada;ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:ada@example.com",
    "ATTENDEE;CN=Bob;EMAIL=bob@example.com:/principals/bob",
  ];
  await store("people", ["VEVENT", ...hour("20300404"), ...people]);
  const [invited] = await listed("people");
  const event = await call("pim_get_event", { event_id: invited.event_id });
  const ada = event.participants.find(
    (person: Result) => person.name === "Ada",
  );
  const bob = event.participants.find(
    (person: Result) => person.name === "Bob",
  );
  check(
    event.organizer === "boss@example.com" &&
      ada?.email === "ada@example.com" &&
      ada.roles.join() === "required" &&
      ada.participation_status === "accepted" &&
      bob?.email === "bob@example.com",
    `people: ${JSON.stringify([event.organizer, event.participants])}`,
  );
  await store(
    "guest",
    ["VEVENT", ...hour("20300404"), "RRULE:FREQ=WEEKLY;COUNT=2"],
    [
      "VEVENT",
      "RECURRENCE-ID:20300411T010000Z",
      ...hour("20300411"),
      ...people,
    ],
  );
  const [guest] = await listed("guest");
  for (const event_id of [
    invited.event_id,
    invited.base_event_id,
    guest.base_event_id,
  ]) {
    await refused("PARTICIPANTS_REFUSED", "pim_update_event", {
      event_id,
      title: "x",
    });
    await refused("PARTICIPANTS_REFUSED", "pim_delete_event", { event_id });
  }

  await store("principal", [
    "VEVENT",
    ...hour("20300404"),
    "ORGANIZER;CN=Boss;EMAIL=boss@example.com:/principals/boss",
    "ATTENDEE:mailto:ada@example.com",
  ]);
  const [principal] = await listed("principal");
  const { organizer } = await call("pim_get_event", {
    event_id: principal.event_id,
  });
  check(organizer === "boss@example.com", `organizer: ${organizer}`);

  const midnight = "DTSTART:20300407T000000Z";
  await store("no-length", ["VEVENT", midnight]);
  await store("zero-length", ["VEVENT", midnight, "DURATION:PT0S"]);
  await store("one-day", ["VEVENT", midnight, "DTEND:20300408T000000Z"]);
  for (const name of ["no-length", "zero-length"]) {
    const [event] = await listed(name);
    await refused("ALL_DAY_REFUSED", "pim_update_event", {
      event_id: event.event_id,
      all_day: true,
    });
  }
  const [day] = await listed("one-day");
  await call("pim_update_event", { event_id: day.event_id, all_day: true });
  check(
    (await call("pim_get_event", { event_id: day.base_event_id })).all_day,
    "made all-day from what is stored",
  );

  await store("date", ["VEVENT", "DTSTART;VALUE=DATE:20300408"]);
  const [date] = await listed("date");
  for (const event of [
    date,
    await call("pim_get_event", { event_id: date.event_id }),
  ])
    check(
      !event.all_day &&
        event.time_zone === "Etc/UTC" &&
        event.start === "2030-04-08T00:00:00" &&
        event.duration === "P1D",
      `what the descriptions say of a date: ${JSON.stringify(event)}`,
    );

  await store("place", [
    "VEVENT",
    ...hour("20300405"),
    "LOCATION:Hall",
    "GEO:37.5;127.0",
  ]);
  const [place] = await listed("place");
  await refused("LOCATION_REFUSED", "pim_update_event", {
    event_id: place.event_id,
    location: "Room 2",
  });
  await call("pim_update_event", {
    event_id: place.event_id,
    description: "Bring card",
  });
  const { list: places } = await jmap("CalendarEvent/get", {
    ids: [place.base_event_id],
    properties: ["description", "locations"],
  });
  check(
    places[0].description === "Bring card" &&
      (Object.values(places[0].locations)[0] as Result).coordinates ===
        "geo:37.5,127",
    "the location is unchanged",
  );

  await store("todo", ["VTODO", "DUE:20300406T010000Z", "STATUS:NEEDS-ACTION"]);
  const { list } = await jmap("CalendarEvent/get", {
    ids: null,
    properties: ["title"],
  });
  const todo = list.find((entry: Result) => entry.title === `${marker} todo`);
  check(todo, "the task is stored");
  check((await listed("todo")).length === 0, "no task among the events");
  await refused("NOT_FOUND", "pim_get_event", { event_id: todo.id });
  await refused("NOT_FOUND", "pim_update_event", {
    event_id: todo.id,
    title: "x",
  });
  await refused("NOT_FOUND", "pim_delete_event", { event_id: todo.id });

  for (const name of stored) await caldav(name);
});

await step("contacts", async () => {
  const books = (await call("pim_list_address_books")).items;
  check(books.length, "an address book");
  const { contact_id } = await call("pim_create_contact", {
    address_book_id: books[0].address_book_id,
    given_name: word,
    surname: "Ada",
    emails: ["ada@example.test"],
    phones: ["+1 555 0100"],
    organization: "Example Org",
    note: "From the VM",
  });
  // Contact search matches whole name words; a hyphen would split the marker.
  await until("contact in the search index", async () => {
    const { items } = await call("pim_search_contacts", { text: word });
    return items.some((card: Result) => card.contact_id === contact_id)
      ? true
      : undefined;
  });
  const card = await call("pim_get_contact", { contact_id });
  check(
    card.emails[0] === "ada@example.test" && card.notes[0] === "From the VM",
    "details",
  );
  await call("pim_update_contact", {
    contact_id,
    emails: ["ada2@example.test"],
    organization: null,
  });
  const updated = await call("pim_get_contact", { contact_id });
  check(
    updated.emails.join() === "ada2@example.test" &&
      updated.organizations.length === 0,
    "updated",
  );
  await call("pim_delete_contact", { contact_id });
  await refused("NOT_FOUND", "pim_get_contact", { contact_id });
});

await step("contacts by date", async () => {
  const [{ address_book_id }] = (await call("pim_list_address_books")).items;
  const names: Record<string, string> = {};
  for (const name of ["one", "two", "three"]) {
    const { contact_id } = await call("pim_create_contact", {
      address_book_id,
      given_name: word,
      surname: name,
    });
    names[contact_id] = name;
    // Stalwart keeps these dates in seconds.
    await sleep(1100);
  }
  const contact_ids = Object.keys(names);
  await call("pim_update_contact", {
    contact_id: contact_ids[0],
    note: "changed",
  });
  const named = (items: Result[]) =>
    items.flatMap(({ contact_id }) => names[contact_id] ?? []).join();
  await until("the contacts in the search index", async () => {
    const { items } = await call("pim_search_contacts", { text: word });
    return items.length === 3 ? true : undefined;
  });
  for (const filter of [{}, { address_book_id }, { text: word }])
    for (const [input, wanted] of [
      [{}, "three,two,one"],
      [{ order: "asc" }, "one,two,three"],
      [{ sort: "updated" }, "one,three,two"],
      [{ sort: "updated", order: "asc" }, "two,three,one"],
    ] as const) {
      const search = { limit: 100, ...filter, ...input };
      const { items, total } = await call("pim_search_contacts", search);
      check(
        named(items) === wanted && total === items.length,
        `${JSON.stringify(search)}: ${named(items)} of ${total}`,
      );
    }
  const first = { text: word, sort: "updated", limit: 2 };
  const page = await call("pim_search_contacts", first);
  const cursor = page.next_cursor;
  const rest = await call("pim_search_contacts", { ...first, cursor });
  check(
    named([...page.items, ...rest.items]) === "one,three,two",
    "pages keep the order",
  );
  const sort = [{ property: "created" }];
  check(
    (await jmap("ContactCard/query", { sort })).ids.length === 0,
    "Stalwart 0.15 sorts no contacts without a filter",
  );
  for (const contact_id of contact_ids)
    await call("pim_delete_contact", { contact_id });
});

await step("the ID of an occurrence elsewhere", async () => {
  /** The ID of the first occurrence of the event that has the number of `id`. */
  const occurrence = (id: string) => `e${id.padStart(6, "a")}`;
  const add = async (type: string) => {
    const create = { new: { name: `${marker} named` } };
    return (await jmap(`${type}/set`, { create })).created.new.id as string;
  };
  const calendar_id = await add("Calendar");
  const [{ address_book_id }] = (await call("pim_list_address_books")).items;
  const event = {
    title: `${marker} occurrence`,
    start: "2030-08-01T09:00:00",
    time_zone: "Asia/Seoul",
    duration: "PT1H",
  };
  const { event_id } = await call("pim_create_event", {
    calendar_id,
    ...event,
  });
  const range = {
    after: "2030-07-31T00:00:00Z",
    before: "2030-08-03T00:00:00Z",
  };
  const [found] = (await call("pim_search_events", range)).items;
  check(
    found.base_event_id === event_id && found.event_id === occurrence(event_id),
    `the form of an occurrence ID: ${JSON.stringify(found)}`,
  );
  const wrong = occurrence(calendar_id);
  const { list } = await jmap("Calendar/get", { ids: [wrong] });
  check(
    list[0]?.id === wrong && list[0].name === `${marker} named`,
    "Stalwart 0.15 answers with a calendar for the ID of an occurrence",
  );

  const { contact_id } = await call("pim_create_contact", {
    address_book_id,
    name: `${marker} named`,
  });
  const { script_id } = await call("pim_save_sieve_script", {
    name: `${marker} named`,
    content: "keep;",
  });
  const objects = async (): Promise<Result[]> => {
    const found = [(await call("pim_list_sieve_scripts")).items];
    for (const type of [
      "Calendar",
      "AddressBook",
      "CalendarEvent",
      "ContactCard",
    ])
      found.push((await jmap(`${type}/get`, { ids: null })).list);
    return found.flat();
  };
  const before = await objects();
  const acted: string[] = [];
  const name = "taken";
  const book = occurrence(address_book_id);
  const contact = occurrence(contact_id);
  for (const [tool, args] of [
    ["pim_create_event", { calendar_id: wrong, ...event }],
    ["pim_update_event", { calendar_id: wrong, event_id }],
    ["pim_search_events", { calendar_id: wrong, ...range }],
    ["pim_create_contact", { address_book_id: book, name }],
    ["pim_search_contacts", { address_book_id: book }],
    ["pim_get_contact", { contact_id: contact }],
    ["pim_update_contact", { contact_id: contact, note: name }],
    ["pim_get_sieve_script", { script_id: occurrence(script_id) }],
    ["pim_activate_sieve_script", { script_id: occurrence(script_id) }],
    [
      "pim_save_sieve_script",
      { script_id: occurrence(script_id), name, content: "keep;" },
    ],
    ["pim_delete_sieve_script", { script_id: occurrence(script_id) }],
    ["pim_delete_contact", { contact_id: contact }],
  ] as [string, Result][]) {
    const code = await call(tool, args).then(
      () => "done",
      (error: unknown) => {
        if (error instanceof ToolError) return error.code;
        throw error;
      },
    );
    if (code !== "NOT_FOUND")
      acted.push(`${tool}(${Object.keys(args)[0]}): ${code}`);
  }
  const after = await objects();
  if (after.length !== before.length) acted.push("an object more or less");
  for (const [index, object] of before.entries())
    if (!isDeepStrictEqual(object, after[index]))
      acted.push(`${object["@type"] ?? object.name} ${object.id} changed`);
  check(acted.length === 0, `acted on something else: ${acted.join("; ")}`);

  await call("pim_update_event", {
    event_id: found.event_id,
    title: `${marker} renamed`,
  });
  check(
    (await call("pim_get_event", { event_id })).title === `${marker} renamed`,
    "event tools take the ID of an occurrence",
  );
  await call("pim_delete_event", { event_id: found.event_id });
  await call("pim_delete_sieve_script", { script_id });
  await call("pim_delete_contact", { contact_id });
  await jmap("Calendar/set", { destroy: [calendar_id] });
});

await step("states that Stalwart ignores", async () => {
  const [calendar] = (await call("pim_list_calendars")).items;
  const [book] = (await call("pim_list_address_books")).items;
  const old = {
    CalendarEvent: await jmap("CalendarEvent/get", { ids: [] }),
    ContactCard: await jmap("ContactCard/get", { ids: [] }),
  };
  const { event_id } = await call("pim_create_event", {
    calendar_id: calendar.calendar_id,
    title: `${marker} state`,
    start: "2030-05-01T09:00:00",
    time_zone: "Asia/Seoul",
    duration: "PT1H",
  });
  const { contact_id } = await call("pim_create_contact", {
    address_book_id: book.address_book_id,
    given_name: word,
  });
  for (const [type, id] of [
    ["CalendarEvent", event_id],
    ["ContactCard", contact_id],
  ] as const) {
    const answer = await jmap(`${type}/set`, {
      ifInState: old[type].state,
      destroy: [id],
    });
    check(
      old[type].state !== answer.newState && answer.destroyed?.[0] === id,
      `Stalwart 0.15 ignores ifInState: ${JSON.stringify(answer)}`,
    );
  }
});

await step("clean up", async () => {
  // The draft sent later is still in Sent; remove everything this run made.
  const { items } = await call("pim_search_emails", {
    text: marker,
    limit: 100,
  });
  const ids = items.map((email: Result) => email.email_id);
  if (ids.length) {
    await call("pim_trash_emails", { email_ids: ids });
    await call("pim_destroy_emails", { email_ids: ids });
  }
  const left = await call("pim_search_emails", { text: marker });
  check(left.items.length === 0, "nothing left behind");
});

console.log("all steps passed");
