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
const basic = (name: string, password: string) =>
  `Basic ${Buffer.from(`${name}:${password}`).toString("base64")}`;
const authorization = basic(user, process.env.PIM_VM_PASS!);
const friendUser = process.env.PIM_VM_FRIEND_USER;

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
/** An input that breaks a rule of the tool is answered with plain text. */
async function rejected(rule: string, name: string, args: Result) {
  const result = await rpc("tools/call", { name, arguments: args });
  check(
    result.isError && result.content[0].text.includes(rule),
    `${name} names the rule ${rule}`,
  );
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
async function carddav(name: string, lines?: string[]): Promise<string> {
  const response = await fetch(
    `${stalwart}/dav/card/${encodeURIComponent(user)}/default/${name}.vcf`,
    lines
      ? {
          method: "PUT",
          headers: { authorization, "content-type": "text/vcard" },
          body: ["BEGIN:VCARD", ...lines, "END:VCARD", ""].join("\r\n"),
        }
      : { headers: { authorization } },
  );
  if (!response.ok) throw new Error(`HTTP ${response.status} for ${name}.vcf`);
  return (await response.text()).replaceAll("\r\n ", "");
}
async function davList(path: string) {
  const response = await fetch(`${stalwart}${path}`, {
    method: "PROPFIND",
    headers: { authorization, depth: "1", "content-type": "application/xml" },
    body: '<propfind xmlns="DAV:"><prop><displayname/><calendar-color xmlns="http://apple.com/ns/ical/"/></prop></propfind>',
  });
  if (response.status !== 207) throw new Error(`HTTP ${response.status}`);
  return (await response.text())
    .split(/<\w+:response>/)
    .slice(1)
    .map((xml) => ({
      href: /<\w+:href>([^<]*)</.exec(xml)![1]!,
      name: /<\w+:displayname>([^<]*)</.exec(xml)?.[1],
      color: /calendar-color[^>]*>([^<]+)</.exec(xml)?.[1],
    }));
}

/** The calendar file of an event, as a client on a phone downloads it. */
async function calendarFile(uid: string): Promise<string[]> {
  const response = await fetch(
    `${stalwart}/dav/cal/${encodeURIComponent(user)}/default/`,
    {
      method: "PROPFIND",
      headers: { authorization, depth: "1", "content-type": "application/xml" },
      body: '<d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data/></d:prop></d:propfind>',
    },
  );
  const files = (await response.text())
    .replaceAll(/&#13;|\r/g, "")
    .match(/BEGIN:VCALENDAR[^]*?END:VCALENDAR/g);
  const file = files
    ?.map((text) => text.replaceAll("\n ", "").split("\n"))
    .find((lines) => lines.includes(`UID:${uid}`));
  check(file, "the calendar file");
  return file;
}
/** What a client gets that asks a calendar for whole entries of one kind. */
async function calendarQuery(
  component: "VEVENT" | "VTODO",
  calendar = "default",
): Promise<string[]> {
  const response = await fetch(
    `${stalwart}/dav/cal/${encodeURIComponent(user)}/${calendar}/`,
    {
      method: "REPORT",
      headers: { authorization, depth: "1", "content-type": "application/xml" },
      body: `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${component}"/></c:comp-filter></c:filter></c:calendar-query>`,
    },
  );
  const text = (await response.text()).replaceAll(/&#13;|\r/g, "");
  return [...text.matchAll(/<!\[CDATA\[([^]*?)\]\]>/g)].map(([, file]) =>
    file!.replaceAll("\n ", ""),
  );
}
async function jmap(
  method: string,
  args: Result,
  as = authorization,
): Promise<Result> {
  const headers = { authorization: as, "content-type": "application/json" };
  const session = (await (
    await fetch(`${stalwart}/jmap/session`, { headers })
  ).json()) as Result;
  const accountId = session.primaryAccounts["urn:ietf:params:jmap:mail"];
  const response = await fetch(`${stalwart}/jmap/`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      using: [
        "core",
        "blob",
        "mail",
        "submission",
        "calendars",
        "contacts",
      ].map((name) => `urn:ietf:params:jmap:${name}`),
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

async function filesOf(email_id: string): Promise<Result[]> {
  const { list } = await jmap("Email/get", {
    ids: [email_id],
    properties: ["attachments"],
  });
  const files: Result[] = list[0].attachments;
  const blobs = await jmap("Blob/get", {
    ids: files.map(({ blobId }) => blobId),
    properties: ["data:asBase64"],
  });
  return files.map(({ blobId, partId, size, ...file }) => ({
    ...file,
    base64: blobs.list.find(({ id }: Result) => id === blobId)["data:asBase64"],
  }));
}
async function structureOf(email_id: string) {
  const { list } = await jmap("Email/get", {
    ids: [email_id],
    properties: ["bodyStructure"],
  });
  const show = ({ type, subParts }: Result): string =>
    subParts ? `${type}(${subParts.map(show).join()})` : type;
  return show(list[0].bodyStructure);
}

const marker = `pim-vm-${crypto.randomUUID().slice(0, 8)}`;
const word = marker.replaceAll("-", "");
const roles: Record<string, string> = {};

await step("tools listed", async () => {
  const { tools } = await rpc("tools/list", {});
  check(tools.length === 56, "every tool allowed");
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

const hidden = "hidden@example.org";
const encoded = (text: string) =>
  `=?utf-8?b?${Buffer.from(text).toString("base64")}?=`;
async function checkHeaders(email_id: string, what: string) {
  const { list } = await jmap("Email/get", {
    ids: [email_id],
    properties: ["blobId"],
  });
  const [{ blobId }] = list;
  const blobs = await jmap("Blob/get", {
    ids: [blobId],
    properties: ["data:asBase64"],
  });
  const raw = Buffer.from(blobs.list[0]["data:asBase64"], "base64").toString();
  const headers = raw
    .split(/^--\w.*$/m)
    .map((part) => part.split("\r\n\r\n")[0])
    .join("");
  check(
    !/^(?:X-Added|Bcc: hidden)/im.test(headers) &&
      !/[\0-\x08\v\f\x0e-\x1f\x7f]|\r(?!\n)|(?<!\r)\n/.test(headers),
    `the headers of ${what}: ${JSON.stringify(headers)}`,
  );
}

await step("line breaks in the headers of others", async () => {
  const added = `\r\nX-Added: 1\r\nBcc: ${hidden}`;
  const file = (name: string, ...lines: string[]) => [
    "--cut",
    ...lines.map((line) => line.replaceAll("<added>", encoded(`x${added}`))),
    ...(lines.some((line) => line.startsWith("Content-Disposition"))
      ? []
      : [`Content-Disposition: attachment; filename=${name}.pdf`]),
    "",
    "x",
  ];
  const message = (subject: string, ...headers: string[]) =>
    [
      `From: ${encoded(`Friend${added}`)} <${friend}>`,
      `To: ${self}, ${encoded(`Other${added}`)} <${friend}>`,
      `Subject: ${encoded(subject)}`,
      "Date: Fri, 04 Dec 2026 09:30:00 +0900",
      ...headers,
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=cut",
      "",
      "--cut",
      "Content-Type: text/plain; charset=utf-8",
      "",
      "as written",
      ...file(
        "a",
        "Content-Type: application/pdf",
        "Content-Location: <added>",
      ),
      ...file(
        "b",
        "Content-Type: application/pdf",
        "Content-Language: <added>",
      ),
      ...file(
        "c",
        "Content-Type: application/pdf",
        "Content-ID: <c\rX-Added: 1>",
      ),
      ...file("d", "Content-Type: application/pdf\rX-Added: 1"),
      ...file(
        "e",
        "Content-Type: application/pdf; charset*=utf-8''a%0D%0AX-Added%3A%201",
      ),
      ...file(
        "f",
        "Content-Type: application/pdf",
        "Content-Disposition: attachment; filename*=utf-8''f%0D%0AX-Added%3A%201%00.pdf",
      ),
      ...file(
        "g",
        "Content-Type: application/pdf",
        "Content-Disposition: inline\rX-Added: 1",
      ),
      "--cut--",
      "",
    ].join("\r\n");
  const endings = [
    added,
    "\rX-Added: 1",
    "\nX-Added: 1",
    "\r\n\tX-Added: 1",
    "\0",
    "\u0085X-Added: 1",
    "\u2028X-Added: 1",
    ` 가격${added}`,
  ];
  const made: string[] = [];
  for (const [index, ending] of endings.entries()) {
    const name = `${marker}.break${index}`;
    const original = await importEmail(
      message(
        `${marker} break ${index}${ending}`,
        `Message-ID: <${name}\r\n X-Added: 1@example.org>`,
        `References: <${name}\rX-Added: 1@example.org>`,
        `Reply-To: <a\rX-Added: 1@example.org>, ${friend}`,
      ),
      roles.inbox!,
    );
    made.push(original);
    const to = [{ email: friend }];
    const answers = { reply_to_email_id: original, text_body: "Thanks." };
    for (const [how, input] of Object.entries({
      reply: { ...answers, to },
      "reply to all": { ...answers, reply_all: true },
      forward: { forward_email_id: original, text_body: "Look.", to },
    })) {
      const { email_id } = await call("pim_create_draft", input);
      made.push(email_id);
      await checkHeaders(email_id, `a ${how} with ${JSON.stringify(ending)}`);
    }
    if (index) continue;
    // Stalwart takes 25 emails for one recipient in an hour by default.
    const sent = await call("pim_send_email", {
      ...answers,
      to,
    });
    await checkHeaders(sent.email_id, "a sent reply");
    const { list } = await jmap("EmailSubmission/get", {
      ids: [sent.submission_id],
      properties: ["envelope"],
    });
    const { rcptTo } = list[0].envelope;
    check(
      rcptTo.length === 1 && rcptTo[0].email === friend,
      `only the named person gets the reply: ${JSON.stringify(rcptTo)}`,
    );
  }
  const draft = await importEmail(
    message(
      `${marker} break${added}`,
      `In-Reply-To: <${marker}\r\n X-Added: 1@example.org>`,
    ),
    roles.drafts!,
    { $draft: true },
  );
  const { email_id } = await call("pim_update_draft", {
    email_id: draft,
    text_body: "second",
  });
  await checkHeaders(email_id, "a changed draft");
  await jmap("Email/set", { destroy: [...made, email_id] });
});

const receive = (
  name: string,
  people = [`From: ${friend}`, `To: ${self}`],
  mailbox = roles.inbox!,
) =>
  importEmail(
    [
      ...people,
      `Subject: ${marker} ${name}`,
      `Message-ID: <${marker}.${name}@example.org>`,
      "",
      "Hello.",
    ].join("\r\n"),
    mailbox,
  );
await step("the original of a reply", async () => {
  const answered = async (email_id: string) =>
    (await call("pim_get_email", { email_id })).flags.answered as boolean;
  const reply = { to: [{ email: friend }], text_body: "Yes." };

  const first = await receive("answered");
  check(!(await answered(first)), "a new email is not answered");
  const { original } = await call("pim_send_email", {
    ...reply,
    reply_to_email_id: first,
  });
  check(
    original.status === "marked" &&
      original.email_ids.join() === first &&
      (await answered(first)),
    `the original is answered: ${JSON.stringify(original)}`,
  );

  const copies = [await receive("later"), await receive("later")];
  const draft = await call("pim_create_draft", {
    ...reply,
    reply_to_email_id: copies[0],
  });
  const changed = await call("pim_update_draft", {
    ...reply,
    email_id: draft.email_id,
    subject: `Re: ${marker} later`,
  });
  const later = await call("pim_send_draft", { email_id: changed.email_id });
  check(
    later.original.status === "marked" &&
      later.original.email_ids.sort().join() === copies.sort().join() &&
      (await answered(copies[0]!)) &&
      (await answered(copies[1]!)),
    `a changed draft finds its original: ${JSON.stringify(later.original)}`,
  );

  const lost = await call("pim_create_draft", {
    ...reply,
    reply_to_email_id: copies[0],
    subject: `${marker} another subject`,
  });
  const other = await call("pim_send_draft", { email_id: lost.email_id });
  check(
    other.original.status === "not_found",
    `another subject is another thread: ${JSON.stringify(other.original)}`,
  );

  const { message_id } = await call("pim_get_email", { email_id: mailId });
  const byHeader = await jmap("Email/query", {
    filter: { header: ["Message-ID", message_id] },
  });
  check(
    byHeader.ids?.length === 0,
    `Stalwart does not find a Message-ID: ${JSON.stringify(byHeader)}`,
  );
});

await step("reply to all", async () => {
  const emails = (people: Result[]) => people.map(({ email }) => email).join();
  const reply = { text_body: "Hello all.", reply_all: true };
  const others = [1, 2, 3, 4].map((n) => `copied-${n}-${self}`);
  const many = await receive("many", [
    `From: ${friend}`,
    `To: Me <${self.toUpperCase()}>, Team: ${others[0]};`,
    `Cc: ${others[1]}, ${friend.toUpperCase()}`,
    `Cc: ${others[2]}`,
  ]);
  const { email_id } = await call("pim_create_draft", {
    ...reply,
    reply_to_email_id: many,
    bcc: [{ email: others[2] }, { email: others[3] }],
  });
  const draft = await call("pim_get_email", { email_id });
  check(
    emails(draft.to) === [friend, others[0]].join() &&
      emails(draft.cc) === others[1] &&
      emails(draft.bcc) === [others[2], others[3]].join(),
    `everybody once: ${JSON.stringify([draft.to, draft.cc, draft.bcc])}`,
  );
  await call("pim_delete_draft", { email_id });

  const list = await receive("listed", [
    `From: ${others[0]}`,
    `To: ${self}`,
    `Reply-To: ${friend}`,
  ]);
  const form = await receive("form", [
    `From: ${self}`,
    `To: ${self}`,
    `Reply-To: ${friend}`,
  ]);
  const own = await receive(
    "own",
    [`From: ${self}`, `To: ${friend}`, `Reply-To: ${others[1]}`],
    roles.sent!,
  );
  for (const reply_to_email_id of [list, form, mailId, own]) {
    const sent = await call("pim_send_email", { ...reply, reply_to_email_id });
    check(
      emails(sent.recipients) === friend && sent.original.status === "marked",
      `the reply goes to the other account: ${JSON.stringify(sent)}`,
    );
  }
  const note = await receive("note", [`From: ${self}`, `To: ${self}`]);
  await refused("NOBODY_TO_ANSWER", "pim_create_draft", {
    ...reply,
    reply_to_email_id: note,
  });
});

await step("forward", async () => {
  const picture = Buffer.from([0x89, 0x50, 0x00, 0xff]).toString("base64");
  const inner = `From: ${friend}\r\nSubject: inner\r\n\r\ninner text`;
  const lines = Array.from({ length: 10_000 }, (_, n) => `line ${n} <of> many`);
  const inside = Buffer.from(Array.from({ length: 2048 }, (_, n) => n % 256));
  // The test script looks for the same content in what the second account received.
  const shown = `\n<p>only in the HTML, 가</p>\r\n<img src="data:image/png;base64,${inside.toString("base64")}"><img src="cid:logo@example.org">`;
  const page = `<!DOCTYPE html><html><head><meta charset=euc-kr><title>of the page</title><body style="margin: 0">${shown}</body></html>`;
  const source = await importEmail(
    [
      `From: The Boss <${friend}>`,
      `To: ${self}, copied-1-${self}`,
      `Cc: copied-2-${self}`,
      `Bcc: hidden-${self}`,
      `Subject: ${marker} forwarded`,
      `Message-ID: <${marker}.forwarded@example.org>`,
      "Date: Tue, 01 Jan 2030 09:00:00 +0900",
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=cut",
      "",
      "--cut",
      "Content-Type: multipart/alternative; boundary=in",
      "",
      "--in",
      "Content-Type: text/plain",
      "",
      ...lines,
      "the end",
      "--in",
      "Content-Type: text/html; charset=utf-8",
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from(page).toString("base64"),
      "--in--",
      "--cut",
      "Content-Type: application/pdf",
      'Content-Disposition: attachment; filename="report.pdf"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("%PDF-1.4 synthetic").toString("base64"),
      "--cut",
      "Content-Type: image/png",
      "Content-Disposition: inline",
      "Content-ID: <logo@example.org>",
      "Content-Transfer-Encoding: base64",
      "",
      picture,
      "--cut",
      "Content-Type: message/rfc822",
      "",
      inner,
      "--cut--",
      "",
    ].join("\r\n"),
    roles.inbox!,
  );
  const block = [
    "---------- Forwarded message ----------",
    `From: The Boss <${friend}>`,
    "Date: 2030-01-01 09:00:00+09:00",
    `Subject: ${marker} forwarded`,
    `To: ${self}, copied-1-${self}`,
    `Cc: copied-2-${self}`,
    "",
    ...lines,
    "the end",
  ].join("\n");
  const textOf = async (email_id: string) => {
    const { list } = await jmap("Email/get", {
      ids: [email_id],
      properties: ["textBody", "bodyValues"],
      fetchTextBodyValues: true,
    });
    const [{ textBody, bodyValues }] = list;
    return bodyValues[textBody[0].partId].value.replaceAll("\r\n", "\n");
  };
  const keywordsOf = async (email_id: string) =>
    (await call("pim_get_email", { email_id })).keywords.join();

  const message = {
    to: [{ email: friend }],
    text_body: "See below.",
    forward_email_id: source,
  };
  const { email_id } = await call("pim_create_draft", message);
  const text = await textOf(email_id);
  check(
    text === `See below.\n\n${block}`,
    `the whole original below the text: ${text.length} characters, ${text.slice(0, 400)}`,
  );
  const files = await filesOf(email_id);
  const structure = await structureOf(email_id);
  check(
    structure ===
      "multipart/mixed(multipart/alternative(text/plain,text/html),application/pdf,image/png,application/octet-stream)",
    `the structure of a forward: ${structure}`,
  );
  const container = `<div style="margin: 0">${shown.replaceAll("\r", "")}</div>`;
  const htmlOf = async (email_id: string): Promise<string> =>
    (await call("pim_get_email", { email_id, include_html: true })).body.html;
  const quoted = await htmlOf(email_id);
  check(
    quoted.startsWith(
      `<div>See below.</div><br><div>---------- Forwarded message ----------<br>From: The Boss &lt;${friend}&gt;<br>`,
    ) &&
      quoted.endsWith(`Cc: copied-2-${self}</div><br>${container}`) &&
      !quoted.includes("hidden-"),
    `the HTML of the original below the text: ${quoted}`,
  );
  const seen = files.map(({ name, type, disposition, cid, base64 }) => [
    name,
    type,
    disposition,
    cid,
    Buffer.from(base64, "base64").toString("latin1"),
  ]);
  check(
    JSON.stringify(seen) ===
      JSON.stringify([
        [
          "report.pdf",
          "application/pdf",
          "attachment",
          null,
          "%PDF-1.4 synthetic",
        ],
        [
          null,
          "image/png",
          "inline",
          "logo@example.org",
          Buffer.from(picture, "base64").toString("latin1"),
        ],
        ["message.eml", "application/octet-stream", "attachment", null, inner],
      ]),
    `every attachment goes along: ${JSON.stringify(seen)}`,
  );
  const draft = await call("pim_get_email", { email_id });
  const original = await call("pim_get_email", { email_id: source });
  check(
    draft.subject === `Fwd: ${marker} forwarded` &&
      draft.thread_id === original.thread_id &&
      draft.references.join() === original.message_id &&
      !draft.in_reply_to.length &&
      !draft.bcc.length,
    `a forward and no reply: ${JSON.stringify({ ...draft, body: null })}`,
  );

  const changed = await call("pim_update_draft", {
    email_id,
    edits: [{ old: "See below.", new: "See this." }],
  });
  check(
    JSON.stringify(await filesOf(changed.email_id)) === JSON.stringify(files) &&
      (await textOf(changed.email_id)) === `See this.\n\n${block}` &&
      (await htmlOf(changed.email_id)) ===
        quoted.replace("See below.", "See this.") &&
      (await keywordsOf(source)) === "",
    "a changed forward keeps the quote and the attachments",
  );
  const later = await call("pim_send_draft", { email_id: changed.email_id });
  check(
    later.original.flag === "forwarded" &&
      later.original.status === "marked" &&
      later.original.email_ids.join() === source &&
      (await keywordsOf(source)) === "$forwarded",
    `the changed draft finds its original: ${JSON.stringify(later.original)}`,
  );
  const html = await call("pim_send_email", {
    ...message,
    subject: `${marker} forwarded as HTML`,
    html_body: "<p>See <b>below</b>.</p>",
  });
  check(html.original.status === "marked", "sent at once");

  // The test script compares these bytes with what the second account received.
  const unread = [
    [
      "text/html",
      '<html><head><meta charset="euc-kr"></head>\r\n<body>\xb0\xa1\n\xb0\xdd</body></html>\r\n',
    ],
    ["text/plain; charset=x-unknown", "\xb0\xa1\r\n\xb0\xdd\n"],
  ] as const;
  for (const [index, [type, bytes]] of unread.entries()) {
    const email_id = await importEmail(
      [
        `From: ${friend}`,
        `To: ${self}`,
        `Subject: ${marker} undecoded ${index}`,
        `Message-ID: <${marker}.undecoded${index}@example.org>`,
        "MIME-Version: 1.0",
        `Content-Type: ${type}`,
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from(bytes, "latin1").toString("base64"),
        "",
      ].join("\r\n"),
      roles.inbox!,
    );
    const { body } = await call("pim_get_email", { email_id });
    check(
      body.undecoded && body.text.includes("\uFFFD"),
      `a body that Stalwart could not read: ${JSON.stringify(body)}`,
    );
    await call("pim_send_email", {
      ...message,
      subject: `${marker} forwarded undecoded ${index}`,
      forward_email_id: email_id,
    });
  }
  check(!original.body.undecoded, "a body that Stalwart could read");

  const large = await importEmail(
    [
      `From: ${friend}`,
      `To: ${self}`,
      `Subject: ${marker} large`,
      "",
      ...Array.from({ length: 70_000 }, () => "x".repeat(73)),
    ].join("\r\n"),
    roles.inbox!,
  );
  const drafts = async () =>
    (await jmap("Email/query", { filter: { inMailbox: roles.drafts } })).ids
      .length as number;
  const before = await drafts();
  const { size } = await refused("WRITE_REJECTED", "pim_create_draft", {
    ...message,
    forward_email_id: large,
    html_body: "<p>See below.</p>",
  });
  check(
    size > 10_000_000 && (await drafts()) === before,
    `a request that is too large stores nothing: ${size}`,
  );
});

await step("a draft is sent once", async () => {
  const create = async (name: string): Promise<string> =>
    (
      await call("pim_create_draft", {
        to: [{ email: friend }],
        subject: `${marker} ${name}`,
        text_body: "Only once.",
      })
    ).email_id;
  const submissions = async (email_id: string) =>
    (await jmap("EmailSubmission/query", { filter: { emailIds: [email_id] } }))
      .ids.length;

  for (const round of [1, 2, 3, 4, 5]) {
    const email_id = await create(`once ${round}`);
    const outcomes = await Promise.all(
      Array.from({ length: 16 }, () =>
        call("pim_send_draft", { email_id }).then(
          () => "sent",
          (error: Error) => error.message,
        ),
      ),
    );
    const known = ["sent", "SEND_UNFINISHED", "NOT_A_DRAFT", "STATE_CHANGED"];
    check(
      (await submissions(email_id)) === 1 &&
        outcomes.filter((outcome) => outcome === "sent").length === 1 &&
        outcomes.every((outcome) => known.includes(outcome)),
      `one of 16 calls sends: ${await submissions(email_id)} submissions, ${outcomes.sort().join()}`,
    );
    const { flags, mailbox_ids } = await call("pim_get_email", { email_id });
    check(
      mailbox_ids.join() === roles.sent &&
        !flags.draft &&
        !flags.send_unfinished,
      "the sent draft is in Sent without the mark",
    );
  }

  const email_id = await create("replaced");
  const mark = () =>
    jmap("Email/set", {
      update: { [email_id]: { "keywords/$pim-sending": true } },
    });
  const first = await mark();
  const second = await mark();
  check(
    first.newState !== first.oldState &&
      email_id in second.updated &&
      second.newState === second.oldState,
    "Stalwart confirms a mark that was there, but keeps the state",
  );
  await refused("SEND_UNFINISHED", "pim_send_draft", { email_id });
  check((await submissions(email_id)) === 0, "nothing was submitted");
  const left = await call("pim_get_email", { email_id });
  check(
    left.flags.send_unfinished && left.flags.draft && !left.keywords.length,
    "the draft shows the unfinished send",
  );
  const fresh = await call("pim_update_draft", {
    email_id,
    to: [{ email: friend }],
    subject: `${marker} replaced`,
    text_body: "Checked with the owner.",
  });
  await call("pim_send_draft", { email_id: fresh.email_id });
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
  const fileOf = (...headers: string[]) => [
    "--cut",
    ...headers,
    "Content-Transfer-Encoding: base64",
    "",
    "JVBERg==",
  ];
  const pdf = fileOf(
    "Content-Type: application/pdf",
    'Content-Disposition: attachment; filename="a.pdf"',
  );
  const textPart = ["--cut", "Content-Type: text/plain", "", "as written"];
  const importDraft = async (headers: string[], ...parts: string[][]) => ({
    email_id: await importEmail(
      [
        ...[
          "Message-ID: <synthetic@client.example.org>",
          "Date: Tue, 01 Jan 2030 09:00:00 +0900",
          "MIME-Version: 1.0",
          `From: Tester <${self}>`,
          `To: ${friend}`,
          `Subject: ${subject}`,
        ].filter((line) => !headers[0]?.startsWith(line.split(" ")[0]!)),
        ...headers,
        ...(parts.length
          ? [
              "Content-Type: multipart/mixed; boundary=cut",
              "",
              ...parts.flat(),
              "--cut--",
            ]
          : [
              "Content-Type: text/plain; charset=UTF-8; format=flowed",
              "Content-Transfer-Encoding: 7bit",
              "",
              "as written",
            ]),
        "",
      ].join("\r\n"),
      roles.drafts!,
      { $draft: true, $seen: true },
    ),
  });
  const kept = {
    "only an HTML part": await store({
      textBody: undefined,
      htmlBody: [{ partId: "html", type: "text/html" }],
    }),
    "a priority": await store({ "header:X-Priority:asText": "1 (Highest)" }),
    "a reply address": await importDraft([`Reply-To: Desk <desk-${self}>`]),
    "two Cc headers": await importDraft([`Cc: a-${self}`, `Cc: b-${self}`]),
    "a named group in Cc": await importDraft([`Cc: Team: a-${self};`]),
    "a named group in From": await importDraft([`From: Team: ${self};`]),
    "an attached text without a name": await importDraft(
      [],
      textPart,
      textPart,
    ),
    "a disposition with a size": await importDraft(
      [],
      textPart,
      fileOf(
        "Content-Type: application/pdf",
        'Content-Disposition: attachment; filename="a.pdf"; size=4',
      ),
    ),
    "a file name in an unknown charset": await importDraft(
      [],
      textPart,
      fileOf(
        "Content-Type: application/pdf",
        "Content-Disposition: attachment; filename*=x-none''%B0%DF.pdf",
      ),
    ),
    "a note on an attachment": await importDraft(
      [],
      textPart,
      fileOf(...pdf.slice(1, 3), "Content-Description: a note"),
    ),
    "a method in the type of an attachment": await importDraft(
      [],
      textPart,
      fileOf(
        "Content-Type: text/calendar; method=REQUEST",
        "Content-Disposition: attachment",
      ),
    ),
    "a parameter of the HTML": await importDraft(
      [],
      [
        "--cut",
        "Content-Type: multipart/alternative; boundary=in",
        "",
        "--in",
        ...textPart.slice(1),
        "--in",
        "Content-Type: text/html; charset=utf-8; version=5",
        "",
        "<p>as written</p>",
        "--in--",
      ],
    ),
    "a picture inside the HTML": await importDraft([], textPart, [
      "--cut",
      "Content-Type: multipart/related; boundary=in",
      "",
      "--in",
      "Content-Type: text/html",
      "",
      "<p>as written</p>",
      "--in--",
    ]),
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
      html_body: null,
      attachments: [],
    });
    check((await read()) === stored, `the draft with ${what} is unchanged`);
  }

  const split = await importDraft(
    [],
    [
      "--cut",
      "Content-Type: text/plain; format=flowed; delsp=yes",
      "",
      "as writ ",
      "ten",
    ],
  );
  const { text } = (await call("pim_get_email", split)).body;
  check(text === "as written", `a split word is joined: ${text}`);
  await call("pim_update_draft", { ...split, ...change });

  const flowed = await importDraft(
    [],
    [
      "--cut",
      "Content-Type: text/plain; charset=UTF-8; format=flowed",
      "",
      "a paragraph ",
      "in two lines",
      "another paragraph",
      "> a quote ",
      "> in two",
      "-- ",
      "Tester",
    ],
  );
  const joined = await call("pim_update_draft", {
    ...flowed,
    edits: [
      { old: "a paragraph in", new: "a text in" },
      { old: "lines", new: "" },
    ],
  });
  const { body } = await call("pim_get_email", {
    email_id: joined.email_id,
  });
  check(
    body.text ===
      "a text in two \nanother paragraph\n> a quote in two\n-- \nTester",
    `the paragraphs of a flowed text stay: ${JSON.stringify(body.text)}`,
  );

  const inCharset = async (charset: string) =>
    importDraft(
      [],
      [
        "--cut",
        `Content-Type: text/plain; charset=${charset}`,
        "Content-Transfer-Encoding: base64",
        "",
        Buffer.from([0xb0, 0xa1, 0xb0, 0xdd]).toString("base64"),
      ],
    );
  const korean = await call("pim_update_draft", {
    ...(await inCharset("euc-kr")),
    subject,
  });
  const { email_id: inUtf8 } = korean;
  const sameText = (await call("pim_get_email", { email_id: inUtf8 })).body
    .text;
  check(sameText === "가격", `a text in EUC-KR stays: ${sameText}`);
  const unknown = await inCharset("x-unknown");
  await refused("DRAFT_CONTENT_REFUSED", "pim_update_draft", {
    ...unknown,
    subject,
  });
  await call("pim_update_draft", { ...unknown, ...change });

  const usual = await importDraft(
    [],
    textPart,
    fileOf(
      ...pdf.slice(1, 3),
      "Content-ID: <report@client.example.org>",
      "Content-Language: ko, en",
      "Content-Location: https://example.org/a.pdf",
    ),
  );
  const [report] = await filesOf(usual.email_id);
  const carried = await call("pim_update_draft", { ...usual, ...change });
  check(
    report?.cid === "report@client.example.org" &&
      JSON.stringify(await filesOf(carried.email_id)) ===
        JSON.stringify([report]),
    `an attachment with the usual headers stays: ${JSON.stringify(report)}`,
  );

  const pdfNamed = (...lines: string[]) =>
    fileOf("Content-Type: application/pdf", ...lines);
  const named = await importDraft(
    [],
    textPart,
    pdfNamed(
      "Content-Disposition: attachment;",
      " filename*=UTF-8''%EA%B2%AC%EC%A0%81.pdf",
    ),
    pdfNamed(
      "Content-Disposition: attachment;",
      " filename*0*=UTF-8''%EA%B2%AC%EC%A0%81;",
      " filename*1=2.pdf",
    ),
    fileOf("Content-Type: application/pdf; name*=UTF-8''%EA%B2%AC.pdf"),
  );
  const renamed = await call("pim_update_draft", { ...named, ...change });
  const names = (await filesOf(renamed.email_id)).map(({ name }) => name);
  check(
    names.join() === "견적.pdf,견적2.pdf,견.pdf",
    `encoded file names stay: ${names.join()}`,
  );

  const { email_id: attached } = await store({
    attachments: [{ blobId: file, type: "application/pdf", name: "a.pdf" }],
  });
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

  const bare = await filesOf(attached);
  const again = await call("pim_update_draft", {
    email_id: attached,
    ...change,
  });
  check(
    bare[0]?.disposition === null &&
      bare[0].name === "a.pdf" &&
      JSON.stringify(await filesOf(again.email_id)) === JSON.stringify(bare),
    `a file without a disposition stays: ${JSON.stringify(bare)}`,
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

await step("attachments", async () => {
  const inner = `From: ${friend}\r\nSubject: inner\r\n\r\ninner text`;
  const files: {
    type: string;
    bytes: Buffer;
    text?: string;
    quotedPrintable?: string;
  }[] = [
    {
      type: "text/csv; charset=euc-kr",
      bytes: Buffer.from([0xb0, 0xa1, 0xb0, 0xdd, 0x0d, 0x0a]),
      text: "가격\r\n",
    },
    { type: "text/plain", bytes: Buffer.from("가격"), text: "가격" },
    {
      type: "text/plain; charset=utf-16",
      bytes: Buffer.from([0xfe, 0xff, 0xac, 0x00]),
      text: "가",
    },
    {
      type: "text/html; charset=iso-8859-1",
      bytes: Buffer.from("<p>caf\xe9</p>", "latin1"),
      text: "<p>café</p>",
    },
    {
      type: "text/plain; charset=iso-8859-1",
      bytes: Buffer.from("caf\xe9 next", "latin1"),
      text: "café next",
      quotedPrintable: "caf=E9 =\r\nnext",
    },
    { type: "text/plain; charset=utf-8", bytes: Buffer.from([0xff, 0x41]) },
    { type: "text/plain; charset=x-unknown", bytes: Buffer.from("AB") },
    { type: "image/png", bytes: Buffer.from([0x89, 0x50, 0x00, 0xff]) },
    { type: "application/octet-stream", bytes: Buffer.alloc(0) },
    { type: "message/rfc822", bytes: Buffer.from(inner) },
    {
      type: "application/pdf",
      bytes: Buffer.alloc(30_000, "%PDF-1.4 synthetic "),
    },
  ];
  const message = [
    `From: Tester <${self}>`,
    `To: ${friend}`,
    `Subject: ${marker} attachments`,
    "MIME-Version: 1.0",
    "Content-Type: multipart/mixed; boundary=cut",
    "",
    "--cut",
    "Content-Type: text/plain",
    "",
    "See the files.",
    ...files.flatMap(({ type, bytes, quotedPrintable }, index) => [
      "--cut",
      `Content-Type: ${type}`,
      `Content-Disposition: attachment; filename="${marker} ${index}"`,
      `Content-Transfer-Encoding: ${quotedPrintable ? "quoted-printable" : "base64"}`,
      "",
      quotedPrintable ?? bytes.toString("base64").replace(/.{76}/g, "$&\r\n"),
    ]),
    "--cut--",
    "",
  ].join("\r\n");
  const { created } = await jmap("Blob/upload", {
    create: { mail: { data: [{ "data:asText": message }] } },
  });
  const imported = await jmap("Email/import", {
    emails: {
      mail: {
        blobId: created.mail.id,
        mailboxIds: { [roles.inbox!]: true },
      },
    },
  });
  const email_id = imported.created.mail.id as string;
  const { attachments } = await call("pim_get_email", { email_id });
  check(attachments.length === files.length, "every file is listed");
  const { list } = await jmap("Email/get", {
    ids: [email_id],
    properties: ["blobId"],
  });
  for (const [index, { type, bytes, text }] of files.entries()) {
    const file = attachments.find(
      ({ name }: Result) => name === `${marker} ${index}`,
    );
    const input = { email_id, blob_id: file.blob_id };
    const tooLarge = async (limit: { max_bytes?: number }) => {
      const { size, limit: most } = await refused(
        "ATTACHMENT_TOO_LARGE",
        "pim_get_attachment",
        { ...input, ...limit },
      );
      check(size === bytes.length && most === 6_000_000, `the size of ${type}`);
    };
    if (bytes.length > 1) await tooLarge({ max_bytes: bytes.length - 1 });
    const read = await call("pim_get_attachment", {
      ...input,
      ...(bytes.length ? { max_bytes: bytes.length } : {}),
    });
    check(
      read.name === file.name &&
        read.size === bytes.length &&
        read.text === text &&
        read.base64 ===
          (text === undefined ? bytes.toString("base64") : undefined),
      `${type} is whole: ${JSON.stringify(read).slice(0, 500)}`,
    );
  }
  await refused("NOT_AN_ATTACHMENT", "pim_get_attachment", {
    email_id: mailId,
    blob_id: attachments[0].blob_id,
  });
  await refused("NOT_AN_ATTACHMENT", "pim_get_attachment", {
    email_id,
    blob_id: list[0].blobId,
  });

  const holding = async (bytes: Buffer) => {
    const type = "application/zip";
    const { created: uploaded } = await jmap("Blob/upload", {
      create: {
        file: { data: [{ "data:asBase64": bytes.toString("base64") }], type },
      },
    });
    const stored = await jmap("Email/set", {
      create: {
        mail: {
          mailboxIds: { [roles.inbox!]: true },
          subject: `${marker} large file`,
          attachments: [{ blobId: uploaded.file.id, type }],
        },
      },
    });
    const email_id = stored.created.mail.id as string;
    const [file] = (await call("pim_get_email", { email_id })).attachments;
    return { email_id, blob_id: file.blob_id };
  };
  const largest = Buffer.alloc(6_000_000, "a large file ");
  const whole = await call("pim_get_attachment", await holding(largest));
  check(
    whole.size === largest.length &&
      whole.base64 === largest.toString("base64"),
    `the largest file is whole: ${whole.size}`,
  );
  const { size, limit } = await refused(
    "ATTACHMENT_TOO_LARGE",
    "pim_get_attachment",
    await holding(Buffer.alloc(6_000_001, "a large file ")),
  );
  check(size === 6_000_001 && limit === 6_000_000, `one byte more: ${size}`);
});

await step("HTML and attachments", async () => {
  const picture = Buffer.from([0x89, 0x50, 0x00, 0xff]);
  const table = Buffer.from([0xb0, 0xa1, 0xb0, 0xdd, 0x0a]);
  const inner = `From: ${friend}\r\nSubject: inner\r\n\r\ninner text`;
  const parts = [
    [
      "Content-Type: image/png",
      `Content-Disposition: inline; filename="${marker}.png"`,
      "Content-ID: <logo@example.org>",
      "Content-Language: ko, en",
      "Content-Location: https://example.org/logo.png",
      "Content-Transfer-Encoding: base64",
      "",
      picture.toString("base64"),
    ],
    [
      "Content-Type: text/csv; charset=euc-kr",
      'Content-Disposition: attachment; size=5; filename="=?utf-8?B?6rCA6rKpLmNzdg==?="',
      "Content-Transfer-Encoding: base64",
      "",
      table.toString("base64"),
    ],
    [
      "Content-Type: message/rfc822",
      "Content-Disposition: attachment",
      "",
      inner,
    ],
    [
      "Content-Type: text/csv",
      'Content-Disposition: inline; filename="lines.csv"',
      "Content-Transfer-Encoding: base64",
      "",
      Buffer.from("1\n2\n").toString("base64"),
    ],
    [
      "Content-Type: image/png",
      "Content-ID: <bare@example.org>",
      "Content-Transfer-Encoding: base64",
      "",
      picture.toString("base64"),
    ],
    [
      "Content-Type: application/xml; charset=us-ascii",
      'Content-Disposition: attachment; filename="a.xml"',
      "",
      "<a/>",
    ],
    [
      "Content-Type: text/csv; charset=us-ascii",
      'Content-Disposition: attachment; filename="ascii.csv"',
      "",
      "1,2",
    ],
  ];
  const source = await importEmail(
    [
      `From: ${friend}`,
      `To: ${self}`,
      `Subject: ${marker} source`,
      "MIME-Version: 1.0",
      "Content-Type: multipart/mixed; boundary=cut",
      "",
      "--cut",
      "Content-Type: text/plain",
      "",
      "Seven files.",
      ...parts.flatMap((part) => ["--cut", ...part]),
      "--cut--",
      "",
    ].join("\r\n"),
    roles.inbox!,
  );
  const reusable = await filesOf(source);
  check(
    reusable.length === 7 &&
      reusable[4]!.disposition === null &&
      reusable[5]!.charset === "us-ascii" &&
      reusable[0]!.cid === "logo@example.org" &&
      reusable[0]!.language.join() === "ko,en" &&
      reusable[0]!.location === "https://example.org/logo.png" &&
      reusable[1]!.name === "가격.csv" &&
      reusable[1]!.charset === "euc-kr" &&
      Buffer.from(reusable[2]!.base64, "base64").toString() === inner,
    `the parts of another client: ${JSON.stringify(reusable)}`,
  );
  const { attachments } = await call("pim_get_email", { email_id: source });
  const mail = {
    to: [{ email: friend }],
    subject: `${marker} html and files`,
    text_body: "See the files. 가",
    html_body: "<p>See the <b>files</b>. 가</p>\n<p>&amp;</p>",
    attachments: [
      ...attachments.map(({ blob_id }: Result) => ({
        email_id: source,
        blob_id,
      })),
      { name: 'new "가".csv', type: "text/csv", text: "가,1\n나,2\n" },
      {
        name: "new.bin",
        type: "application/octet-stream",
        base64: picture.toString("base64"),
      },
    ],
  };
  const none = { charset: null, cid: null, language: null, location: null };
  const expected = [
    ...reusable.map((part) => {
      if (part.name === "lines.csv")
        return { ...part, disposition: "attachment" };
      return part.type === "message/rfc822"
        ? { ...part, type: "application/octet-stream", name: "message.eml" }
        : part;
    }),
    {
      ...none,
      name: 'new "가".csv',
      type: "text/csv",
      charset: "utf-8",
      disposition: "attachment",
      base64: Buffer.from("가,1\n나,2\n").toString("base64"),
    },
    {
      ...none,
      name: "new.bin",
      type: "application/octet-stream",
      disposition: "attachment",
      base64: picture.toString("base64"),
    },
  ];
  const sorted = (files: Result[]) =>
    JSON.stringify(
      files.map((file) =>
        Object.entries(file).sort(([a], [b]) => (a < b ? -1 : 1)),
      ),
    );
  const charsetsOf = async (email_id: string) => {
    const { list } = await jmap("Email/get", {
      ids: [email_id],
      properties: ["attachments"],
      bodyProperties: ["name", "headers"],
    });
    return list[0].attachments
      .filter(({ headers }: Result) =>
        headers.some(({ value }: Result) => /charset=/i.test(value)),
      )
      .map(({ name }: Result) => name)
      .join();
  };
  const draft = await call("pim_create_draft", mail);
  const files = await filesOf(draft.email_id);
  check(
    (await charsetsOf(source)) === "가격.csv,a.xml,ascii.csv" &&
      (await charsetsOf(draft.email_id)) ===
        '가격.csv,a.xml,ascii.csv,new "가".csv',
    `the parts that name a charset: ${await charsetsOf(draft.email_id)}`,
  );
  check(
    sorted(files) === sorted(expected),
    `every file as it was: ${sorted(files)} instead of ${sorted(expected)}`,
  );
  const structure = await structureOf(draft.email_id);
  check(
    structure ===
      "multipart/mixed(multipart/alternative(text/plain,text/html),image/png,text/csv,application/octet-stream,text/csv,image/png,application/xml,text/csv,text/csv,application/octet-stream)",
    `the structure: ${structure}`,
  );
  await call("pim_delete_draft", { email_id: draft.email_id });
  await refused("NOT_AN_ATTACHMENT", "pim_send_email", {
    ...mail,
    attachments: [{ email_id: mailId, blob_id: attachments[0].blob_id }],
  });
  await call("pim_send_email", mail);
});

await step("drafts of Bulwark", async () => {
  const original = await call("pim_get_email", { email_id: mailId });
  const contents = {
    pdf: Buffer.from("%PDF-1.4 synthetic"),
    csv: Buffer.from([0xb0, 0xa1, 0x2c, 0x31, 0x0a]),
    png: Buffer.from([0x89, 0x50, 0x00, 0xff]),
    eml: Buffer.from(`From: ${friend}\r\nSubject: inner\r\n\r\ninner`),
  };
  const { created } = await jmap("Blob/upload", {
    create: Object.fromEntries(
      Object.entries(contents).map(([name, bytes]) => [
        name,
        { data: [{ "data:asBase64": bytes.toString("base64") }] },
      ]),
    ),
  });
  const file = (blob: keyof typeof contents, type: string, name: string) => ({
    blobId: created[blob].id,
    type,
    name,
    disposition: "attachment",
  });
  // What createDraft of Bulwark 1.14.2 sends (lib/jmap/client.ts).
  const common = {
    from: [{ name: "Tester", email: self }],
    to: [{ name: "Friend", email: friend }],
    cc: [{ email: `copied-${self}` }],
    subject: `Re: ${marker} hello`,
    keywords: { $seen: true, $draft: true },
    mailboxIds: { [roles.drafts!]: true },
    inReplyTo: [original.message_id],
    references: [original.message_id],
  };
  const withHtml = {
    ...common,
    bodyValues: {
      text: { value: "as written" },
      html: { value: "<p>as <b>written</b></p>" },
    },
    textBody: [{ partId: "text", type: "text/plain" }],
    htmlBody: [{ partId: "html", type: "text/html" }],
    attachments: [
      file("pdf", "application/pdf", `${marker} report (1); "final".pdf`),
      file("csv", "text/csv", "가격표 2030년 상반기 최종본 검토용.csv"),
      {
        ...file("png", "image/png", "logo.png"),
        disposition: "inline",
        cid: "0b5c9a52-synthetic@webmail",
      },
      file("eml", "message/rfc822", "inner.eml"),
    ],
  };
  const store = async (draft: Result): Promise<string> => {
    const answer = await jmap("Email/set", { create: { draft } });
    check(answer.created?.draft, `stored: ${JSON.stringify(answer)}`);
    return answer.created.draft.id;
  };
  const bodiesOf = async (email_id: string) => {
    const { list } = await jmap("Email/get", {
      ids: [email_id],
      properties: ["bodyValues"],
      fetchAllBodyValues: true,
    });
    return Object.values(list[0].bodyValues as Result)
      .map(({ value }) => value)
      .slice(0, 2);
  };
  const same = (a: unknown, b: unknown) =>
    JSON.stringify(a) === JSON.stringify(b);
  const change = {
    to: [{ email: friend }],
    subject: `Re: ${marker} hello`,
    text_body: "changed",
  };
  const bodies = "multipart/alternative(text/plain,text/html)";
  const others = "application/pdf,text/csv,image/png";
  const files = `${others},application/octet-stream`;

  let email_id = await store(withHtml);
  const before = await filesOf(email_id);
  check(
    (await structureOf(email_id)) ===
      `multipart/mixed(${bodies},${others},message/rfc822)` &&
      same(
        before.map(({ base64 }) => base64),
        Object.values(contents).map((bytes) => bytes.toString("base64")),
      ),
    `what Stalwart stores: ${await structureOf(email_id)}`,
  );
  await refused("HTML_BODY_REQUIRED", "pim_update_draft", {
    email_id,
    ...change,
  });
  const update = async (more: Result) => {
    const updated = await call("pim_update_draft", {
      email_id,
      ...change,
      ...more,
    });
    check(updated.replaced === email_id, "the old draft is named");
    await refused("NOT_FOUND", "pim_get_email", { email_id });
    email_id = updated.email_id;
  };
  const html_body = "<p>chang<b>ed</b></p>";
  await refused("ATTACHMENTS_REQUIRED", "pim_update_draft", {
    email_id,
    ...change,
    html_body,
  });
  const { attachments } = await call("pim_get_email", { email_id });
  await update({
    html_body,
    attachments: attachments.map(({ blob_id }: Result) => ({
      email_id,
      blob_id,
    })),
  });
  const kept = before.map((part) =>
    part.type === "message/rfc822"
      ? { ...part, type: "application/octet-stream" }
      : part,
  );
  check(
    (await structureOf(email_id)) === `multipart/mixed(${bodies},${files})` &&
      same(await bodiesOf(email_id), ["changed", html_body]),
    `the new HTML: ${JSON.stringify(await bodiesOf(email_id))}`,
  );
  check(
    same(await filesOf(email_id), kept),
    `the attachments stay: ${JSON.stringify([kept, await filesOf(email_id)])}`,
  );
  const after = await call("pim_get_email", { email_id });
  check(
    after.thread_id === original.thread_id &&
      after.cc[0]?.email === `copied-${self}`,
    "the thread and the copy stay",
  );
  await update({ html_body: null });
  check(
    (await structureOf(email_id)) === `multipart/mixed(text/plain,${files})` &&
      same(await filesOf(email_id), kept),
    `null removes only the HTML: ${await structureOf(email_id)}`,
  );
  const [, table] = (await call("pim_get_email", { email_id })).attachments;
  await update({
    attachments: [
      { email_id, blob_id: table.blob_id },
      { name: "new.txt", type: "text/plain", text: "new" },
    ],
  });
  const [first, second, third] = await filesOf(email_id);
  check(
    same(first, before[1]) && second?.name === "new.txt" && !third,
    "the attachments that the call names",
  );
  await update({ attachments: [] });
  check(
    (await structureOf(email_id)) === "text/plain",
    "no attachment is left",
  );
  await call("pim_delete_draft", { email_id });

  email_id = await store({
    ...common,
    bodyValues: { "1": { value: "as written" } },
    textBody: [{ partId: "1" }],
    attachments: withHtml.attachments.slice(0, 3),
  });
  await update({});
  check(
    same(await filesOf(email_id), before.slice(0, 3)),
    "the attachments of a plain text draft stay",
  );
  await call("pim_delete_draft", { email_id });

  const page = [
    '<p style="color: #123456">Dear Anna &amp; Bo,</p>',
    `<p>the <b>plan</b> is 가 ready.  ${"and long ".repeat(200)}</p>`,
    '<img src="cid:0b5c9a52-synthetic@webmail" alt="logo">',
    `<img src="data:image/png;base64,${contents.png.toString("base64")}">`,
    "<p>-- <br>Tester</p>",
    "",
  ].join("\r\n");
  const words = "Dear Anna & Bo,\n\nthe plan is 가 ready. \n\n-- \nTester\n";
  const attached = withHtml.attachments.slice(0, 3);
  const bodyValues = { text: { value: words }, html: { value: page } };
  email_id = await store({ ...withHtml, bodyValues, attachments: attached });
  const only = async (more: Result) => {
    ({ email_id } = await call("pim_update_draft", { email_id, ...more }));
  };
  const holds = async (text: string, html: string, what: string) => {
    const { body } = await call("pim_get_email", {
      email_id,
      include_html: true,
    });
    check(
      body.text === text && body.html === html,
      `${what}: ${JSON.stringify(body)}`,
    );
    check(
      same(await filesOf(email_id), before.slice(0, 3)),
      `${what}, and the pictures and files stay`,
    );
  };
  const html = page.replaceAll("\r\n", "\n");
  await holds(words, html, "a draft with a signature and pictures");
  await only({ subject: `Re: ${marker} hello again` });
  await holds(words, html, "only the subject changes");
  const { to } = await call("pim_get_email", { email_id });
  check(to[0]?.name === "Friend", "the recipients stay");
  await only({ edits: [{ old: "Anna & Bo", new: "Cleo <3" }] });
  const named = [
    words.replace("Anna & Bo", "Cleo <3"),
    html.replace("Anna &amp; Bo", "Cleo &lt;3"),
  ] as const;
  await holds(...named, "one edit for both bodies");
  const wrong = await refused("EDIT_REFUSED", "pim_update_draft", {
    email_id,
    edits: [
      { old: "Cleo", new: "Dan" },
      { old: "the plan", new: "a plan" },
    ],
  });
  check(
    same(wrong, { edit: 1, body: "html", found: 0 }),
    `the edit that does not fit: ${JSON.stringify(wrong)}`,
  );
  await holds(...named, "a refused edit changes nothing");
  await only({
    edits: [
      { old: "the plan", new: "a plan", in: "text" },
      { old: "the <b>plan</b>", new: "a <i>plan</i>", in: "html" },
    ],
  });
  await holds(
    named[0].replace("the plan", "a plan"),
    named[1].replace("the <b>plan</b>", "a <i>plan</i>"),
    "one edit for each body",
  );
  await call("pim_delete_draft", { email_id });
});

await step("refused recipients", async () => {
  if (!nobody) return;
  const inDrafts = async (email_id: string) => {
    const email = await call("pim_get_email", { email_id });
    check(
      email.mailbox_ids.join() === roles.drafts &&
        email.flags.draft &&
        !email.flags.send_unfinished,
      "a refused email is a draft in Drafts only, ready to be sent",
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
    ["pim_get_attachment", { email_id: thread_id, blob_id: "x" }],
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
    ["pim_send_email", { ...letter, forward_email_id: thread_id }],
    [
      "pim_create_draft",
      {
        ...letter,
        subject: "x",
        attachments: [{ email_id: thread_id, blob_id: "x" }],
      },
    ],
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
    duration: "PT1H",
    location: "Room 1",
  });
  const range = {
    after: "2030-03-01T00:00:00Z",
    before: "2030-03-08T00:00:00Z",
    time_zone: "Asia/Seoul",
  };
  const byRange = await call("pim_search_events", range);
  const listed = byRange.items.find(
    (event: Result) => event.title === `${marker} meeting`,
  );
  check(
    listed?.time_zone === "Asia/Seoul",
    `a new event is in the time zone of the setting: ${listed?.time_zone}`,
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
  for (const time_zone of ["+09:00", "PST"])
    await rejected("unknown IANA time zone", "pim_update_event", {
      event_id,
      time_zone,
    });
  await call("pim_update_event", { event_id, time_zone: "asia/tokyo" });
  check(
    (await call("pim_get_event", { event_id })).time_zone === "Asia/Tokyo",
    "a time zone in small letters",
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
    (await call("pim_get_event", { event_id: day.event_id })).all_day &&
      (await calendarFile(day.uid)).includes("DTSTART;VALUE=DATE:20300305"),
    "all day",
  );
  await call("pim_delete_event", { event_id: day.event_id });
  await call("pim_delete_event", { event_id });
  await refused("NOT_FOUND", "pim_get_event", { event_id });
});

await step("a new calendar and its new name", async () => {
  const home = `/dav/cal/${encodeURIComponent(user)}/`;
  const listed = async (calendar_id: string) =>
    (await call("pim_list_calendars")).items.find(
      (item: Result) => item.calendar_id === calendar_id,
    );
  const names = [`${marker} new`, `${marker} 새 이름`] as const;
  const { calendar_id } = await call("pim_create_calendar", {
    name: names[0],
    color: "#3366ff",
  });
  const made = await listed(calendar_id);
  check(
    made?.name === names[0] && made.color === "#3366ff" && !made.is_default,
    `listed: ${JSON.stringify(made)}`,
  );
  const { event_id } = await call("pim_create_event", {
    calendar_id,
    title: `${marker} kept`,
    start: "2030-07-01T09:00:00",
    time_zone: "Asia/Seoul",
    duration: "PT1H",
  });
  const before = (await davList(home)).find((one) => one.name === names[0]);
  check(before, "a CalDAV client sees the new calendar");
  check(before.color === undefined, "CalDAV does not show the JMAP colour");
  const painted = await fetch(`${stalwart}${before.href}`, {
    method: "PROPPATCH",
    headers: { authorization, "content-type": "application/xml" },
    body: '<propertyupdate xmlns="DAV:"><set><prop><calendar-color xmlns="http://apple.com/ns/ical/">#FF0000FF</calendar-color></prop></set></propertyupdate>',
  });
  check(painted.ok, "a phone sets a colour");
  const phoneColor = async () =>
    (await davList(home)).find((one) => one.href === before.href)?.color;
  check((await phoneColor()) === "#FF0000FF", "the phone sees its own colour");
  check(
    (await listed(calendar_id)).color === "#3366ff",
    "the colour of the phone does not reach JMAP",
  );
  const entries = async () =>
    (await davList(before.href))
      .map((one) => one.href)
      .filter((href) => href !== before.href);
  const [entry, ...others] = await entries();
  check(entry && !others.length, "a CalDAV client sees the event");

  await call("pim_update_calendar", { calendar_id, name: names[1] });
  const renamed = await listed(calendar_id);
  check(
    renamed?.name === names[1] && renamed.color === "#3366ff",
    `renamed: ${JSON.stringify(renamed)}`,
  );
  check(
    (await davList(home)).find((one) => one.href === before.href)?.name ===
      names[1],
    "a CalDAV client sees the new name at the same address",
  );
  check((await entries()).join() === entry, "the event stays for CalDAV");
  const kept = await call("pim_search_events", {
    after: "2030-06-30T00:00:00Z",
    before: "2030-07-03T00:00:00Z",
    time_zone: "Asia/Seoul",
    calendar_id,
  });
  check(
    kept.items.length === 1 && kept.items[0].title === `${marker} kept`,
    "the event stays",
  );

  await call("pim_update_calendar", { calendar_id, color: null });
  const plain = await listed(calendar_id);
  check(plain.color === null && plain.name === names[1], "only the colour");
  check((await phoneColor()) === "#FF0000FF", "the phone keeps its colour");
  await refused("NOT_FOUND", "pim_update_calendar", {
    calendar_id: `a${calendar_id}`,
    name: "x",
  });
  const longest = "x".repeat(255);
  await call("pim_update_calendar", { calendar_id, name: longest });
  check((await listed(calendar_id)).name === longest, "255 bytes fit");
  await call("pim_delete_event", { event_id });
  const { destroyed } = await jmap("Calendar/set", { destroy: [calendar_id] });
  check(destroyed?.length === 1, "the calendar is empty and gone");
});

await step("new events in a calendar query", async () => {
  const work = "R%26D%20plan";
  const collection = (method: string) =>
    fetch(`${stalwart}/dav/cal/${encodeURIComponent(user)}/${work}/`, {
      method,
      headers: { authorization },
    });
  const known = (await call("pim_list_calendars")).items.map(
    (calendar: Result) => calendar.calendar_id,
  );
  check((await collection("MKCALENDAR")).ok, "a second calendar");
  const { items } = await call("pim_list_calendars");
  const added = items.find(
    (calendar: Result) => !known.includes(calendar.calendar_id),
  );
  for (const [calendar_id, name] of [
    [known[0], "default"],
    [added.calendar_id, work],
  ]) {
    const before = (await calendarQuery("VEVENT", name)).length;
    const made = await call("pim_create_event", {
      calendar_id,
      title: `${marker} queried`,
      start: "2030-02-04T09:30:00",
      time_zone: "Asia/Seoul",
      duration: "PT1H",
      reminders: [0],
    });
    check(!made.incomplete_file, "the file is complete");
    const { event_id } = made;
    await call("pim_update_event", { event_id, description: "Bring card" });
    const files = await calendarQuery("VEVENT", name);
    const file = files.find((text) => text.includes(`UID:${made.uid}\n`));
    check(files.length === before + 1 && file, "the event in the query");
    for (const line of [
      "VERSION:2.0",
      "PRODID:-//pim-mcp//EN",
      "DTSTART;TZID=Asia/Seoul:20300204T093000",
      "DESCRIPTION:Bring card",
      "TRIGGER:PT0S",
    ])
      check(file.includes(`${line}\n`), `${line} in ${file}`);
    await call("pim_delete_event", { event_id });
  }
  check((await collection("DELETE")).ok, "the second calendar removed");

  const calendar_id = known[0];
  for (const more of [{}, { prodId: "-//other//EN" }]) {
    const uid = crypto.randomUUID();
    const { created } = await jmap("CalendarEvent/set", {
      create: {
        other: {
          uid,
          calendarIds: { [calendar_id]: true },
          title: `${marker} jmap`,
          start: "2030-02-05T09:30:00",
          timeZone: "Asia/Seoul",
          duration: "PT1H",
          ...more,
        },
      },
    });
    const event_id = created.other.id;
    await call("pim_update_event", { event_id, description: "Bring card" });
    const files = await calendarQuery("VEVENT");
    check(
      files.includes("") && !files.some((text) => text.includes(uid)),
      "Stalwart 0.15 returns an event of another JMAP client empty",
    );
    check(
      (await calendarFile(uid)).includes("DESCRIPTION:Bring card"),
      "the same event in a listing",
    );
    await call("pim_delete_event", { event_id });
  }
});

await step("events on a night when the clocks change", async () => {
  const calendar_id = (await call("pim_list_calendars")).items[0].calendar_id;
  const event = {
    calendar_id,
    title: `${marker} night`,
    duration: "PT1H",
    time_zone: "America/New_York",
  };
  const found = async () =>
    (
      await call("pim_search_events", {
        after: "2030-01-01T00:00:00Z",
        before: "2030-12-30T00:00:00Z",
        time_zone: "Etc/UTC",
        limit: 100,
      })
    ).items.filter((one: Result) => one.title === event.title).length;
  const { event_id } = await call("pim_create_event", {
    ...event,
    start: "2030-11-02T01:30:00",
  });
  check((await found()) === 1, "the night before");
  for (const [start, keepsStart] of [
    ["2030-11-03T01:30:00", false],
    ["2030-03-10T02:30:00", false],
    ["2030-11-03T00:30:00", true],
    ["2030-03-10T01:30:00", true],
  ] as const) {
    await refused("TIME_REFUSED", "pim_update_event", { event_id, start });
    await rejected("Etc/UTC", "pim_create_event", { ...event, start });
    check((await found()) === 1, "nothing was changed");
    await jmap("CalendarEvent/set", { update: { [event_id]: { start } } });
    check(
      (await found()) === 0 &&
        (await call("pim_get_event", { event_id })).start ===
          (keepsStart ? start : null),
      `Stalwart 0.15 loses an event at ${start}`,
    );
    await jmap("CalendarEvent/set", {
      update: {
        [event_id]: { start: "2030-11-02T01:30:00", timeZone: event.time_zone },
      },
    });
  }
  await call("pim_update_event", {
    event_id,
    start: "2030-11-03T05:30:00",
    time_zone: "Etc/UTC",
  });
  check((await found()) === 1, "the same night in UTC");
  await call("pim_delete_event", { event_id });
});

await step("what overlaps a range", async () => {
  const calendar_id = (await call("pim_list_calendars")).items[0].calendar_id;
  const title = `${marker} leave`;
  const between = async (
    time_zone: string,
    after: string,
    before: string,
    more: Result = {},
  ): Promise<Result[]> =>
    (
      await call("pim_search_events", {
        after: `2027-${after}`,
        before: `2027-${before}`,
        time_zone,
        ...more,
      })
    ).items.filter((event: Result) => event.title.startsWith(marker));
  const days = async (...range: Parameters<typeof between>) =>
    (await between(...range))
      .filter((event) => event.title === title)
      .map((event) => event.start.slice(5, 10))
      .join();
  const { event_id, uid } = await call("pim_create_event", {
    calendar_id,
    title,
    start: "2027-06-01T00:00:00",
    duration: "P1D",
    all_day: true,
  });
  const early = await call("pim_create_event", {
    calendar_id,
    title: `${marker} early`,
    start: "2027-06-01T08:10:00",
    duration: "PT10M",
    time_zone: "Asia/Seoul",
  });
  const eight = [
    "Asia/Seoul",
    "06-01T08:00:00+09:00",
    "06-01T08:30:00+09:00",
  ] as const;
  const morning = await between(...eight);
  check(
    morning.map((event) => event.title).join() === `${title},${marker} early`,
    `a morning in Seoul: ${JSON.stringify(morning)}`,
  );
  check(
    morning[0]!.all_day &&
      morning[0]!.time_zone === null &&
      morning[0]!.start === "2027-06-01T00:00:00" &&
      morning[0]!.utc_start === "2027-05-31T15:00:00Z",
    `the all-day event: ${JSON.stringify(morning[0])}`,
  );
  const { items: unnamed } = await call("pim_search_events", {
    after: "2027-06-01T08:00:00+09:00",
    before: "2027-06-01T08:30:00+09:00",
  });
  check(
    unnamed.some(
      (event: Result) =>
        event.title === title && event.utc_start === "2027-05-31T15:00:00Z",
    ),
    `the time zone of the setting: ${JSON.stringify(unnamed)}`,
  );
  check((await days(...eight, { calendar_id })) === "06-01", "in its calendar");
  await until("all-day event in the search index", async () =>
    (await days(...eight, { text: marker })) === "06-01" ? true : undefined,
  );
  for (const [zone, after, before, expected] of [
    ["Asia/Seoul", "05-31T22:00:00+09:00", "06-01T00:00:00+09:00", ""],
    ["Asia/Seoul", "05-31T22:00:00+09:00", "06-01T00:00:01+09:00", "06-01"],
    ["Asia/Seoul", "06-01T23:59:00+09:00", "06-02T09:00:00+09:00", "06-01"],
    ["Asia/Seoul", "06-02T00:00:00+09:00", "06-02T09:00:00+09:00", ""],
    ["America/New_York", "05-31T21:00:00-04:00", "05-31T23:00:00-04:00", ""],
    [
      "America/New_York",
      "06-01T21:00:00-04:00",
      "06-01T23:00:00-04:00",
      "06-01",
    ],
    ["America/New_York", "11-07T05:20:00Z", "11-07T06:40:00Z", ""],
    ["Pacific/Kiritimati", "05-31T09:30:00Z", "05-31T10:00:00.500Z", "06-01"],
  ] as const) {
    const found = await days(zone, after, before);
    check(found === expected, `${after} in ${zone}: ${found}`);
  }

  const { event_id: sunday } = await call("pim_create_event", {
    calendar_id,
    title,
    start: "2027-09-05T00:00:00",
    duration: "P1D",
    all_day: true,
  });
  for (const [after, before, expected] of [
    ["09-05T03:30:00Z", "09-05T04:00:00Z", ""],
    ["09-05T04:00:00Z", "09-05T04:30:00Z", "09-05"],
    ["09-06T02:30:00Z", "09-06T03:00:00Z", "09-05"],
    ["09-06T03:00:00Z", "09-06T03:30:00Z", ""],
  ] as const) {
    const found = await days("America/Santiago", after, before);
    check(found === expected, `a midnight that is skipped, ${after}: ${found}`);
  }
  await call("pim_delete_event", { event_id: sunday });

  const store = (name: string, ...entries: string[][]) =>
    caldav(
      `${marker}-${name}`,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//pim-mcp//vm//EN",
        ...entries.flatMap((lines) => [
          "BEGIN:VEVENT",
          `UID:${marker}-${name}`,
          "DTSTAMP:20270101T000000Z",
          `SUMMARY:${marker} ${name}`,
          ...lines,
          "END:VEVENT",
        ]),
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
  const twice = "RRULE:FREQ=DAILY;COUNT=2";
  await store("utc", ["DTSTART:20270701T090000Z", "DURATION:PT1H", twice]);
  await store("floating", ["DTSTART:20270701T090000", "DURATION:PT1H", twice]);
  await store("flight", [
    "DTSTART;TZID=America/New_York:20270701T090000",
    "DTEND;TZID=America/Los_Angeles:20270701T120000",
    twice,
  ]);
  await store("night", [
    "DTSTART;TZID=America/New_York:20270314T003000",
    "DURATION:PT3H",
  ]);
  await store("weekend", [
    "DTSTART;TZID=America/New_York:20270312T100000",
    "DTEND;TZID=America/New_York:20270315T100000",
  ]);
  await store("moment", ["DTSTART:20270715T100000Z", "DTEND:20270715T100000Z"]);
  await store(
    "standup",
    ["DTSTART:20270712T090000Z", "DURATION:PT1H", twice],
    [
      "RECURRENCE-ID:20270713T090000Z",
      "DTSTART;VALUE=DATE:20270713",
      "DTEND;VALUE=DATE:20270714",
      "DESCRIPTION:pomelo",
    ],
  );
  await store(
    "briefing",
    ["DTSTART;TZID=America/New_York:20270719T090000", "DURATION:PT1H", twice],
    [
      "RECURRENCE-ID;TZID=America/New_York:20270720T090000",
      "DTSTART;VALUE=DATE:20270720",
      "DTEND;VALUE=DATE:20270721",
    ],
  );
  await store(
    "visit",
    [
      "DTSTART;TZID=Asia/Seoul:20270721T140000",
      "DTEND;TZID=Asia/Seoul:20270721T150000",
      twice,
    ],
    [
      "RECURRENCE-ID;TZID=Asia/Seoul:20270722T140000",
      "DTSTART;TZID=America/New_York:20270722T080000",
      "DTEND;TZID=America/New_York:20270722T110000",
    ],
  );
  await store(
    "focus",
    [
      "DTSTART;TZID=Asia/Seoul:20270726T100000",
      "DTEND;TZID=Asia/Seoul:20270726T120000",
      "RRULE:FREQ=DAILY;COUNT=3",
    ],
    [
      "RECURRENCE-ID;TZID=Asia/Seoul:20270727T100000",
      "DTSTART;TZID=Asia/Seoul:20270728T100000",
      "DTEND;TZID=Asia/Seoul:20270728T101500",
    ],
  );
  await store(
    "retreat",
    ["DTSTART;VALUE=DATE:20270705", "DTEND;VALUE=DATE:20270706", twice],
    [
      "RECURRENCE-ID;VALUE=DATE:20270706",
      "DTSTART;TZID=Asia/Seoul:20270706T100000",
      "DTEND;TZID=Asia/Seoul:20270706T110000",
    ],
  );
  const named = async (name: string, ...range: Parameters<typeof between>) =>
    (await between(...range)).filter(
      (event) => event.title === `${marker} ${name}`,
    );
  for (const [name, zone, after, before, expected] of [
    ["utc", "Asia/Seoul", "07-02T18:00:00+09:00", "07-02T18:30:00+09:00", 1],
    ["utc", "Asia/Seoul", "07-02T09:00:00+09:00", "07-02T09:30:00+09:00", 0],
    [
      "floating",
      "Asia/Seoul",
      "07-02T09:00:00+09:00",
      "07-02T09:30:00+09:00",
      1,
    ],
    [
      "floating",
      "Asia/Seoul",
      "07-02T18:00:00+09:00",
      "07-02T18:30:00+09:00",
      0,
    ],
    ["flight", "Etc/UTC", "07-02T13:00:00Z", "07-02T13:30:00Z", 1],
    ["flight", "Etc/UTC", "07-02T18:30:00Z", "07-02T19:00:00Z", 1],
    ["flight", "Etc/UTC", "07-02T19:00:00Z", "07-02T19:30:00Z", 0],
    ["night", "Etc/UTC", "03-14T08:00:00Z", "03-14T08:30:00Z", 1],
    ["night", "Etc/UTC", "03-14T08:30:00Z", "03-14T09:00:00Z", 0],
    ["weekend", "Etc/UTC", "03-15T13:30:00Z", "03-15T13:45:00Z", 1],
    ["weekend", "Etc/UTC", "03-15T14:00:00Z", "03-15T14:30:00Z", 0],
    ["moment", "Etc/UTC", "07-15T09:30:00Z", "07-15T10:30:00Z", 1],
    ["moment", "Etc/UTC", "07-16T09:00:00Z", "07-16T09:30:00Z", 0],
    ["standup", "Asia/Seoul", "07-12T23:00:00Z", "07-12T23:30:00Z", 1],
    ["standup", "Asia/Seoul", "07-13T23:00:00Z", "07-13T23:30:00Z", 0],
    ["briefing", "Asia/Seoul", "07-19T23:00:00Z", "07-19T23:30:00Z", 1],
    ["briefing", "Asia/Seoul", "07-20T23:00:00Z", "07-20T23:30:00Z", 0],
    ["visit", "Asia/Seoul", "07-22T14:30:00Z", "07-22T14:45:00Z", 1],
    ["visit", "Asia/Seoul", "07-22T15:00:00Z", "07-22T15:30:00Z", 0],
    ["focus", "Asia/Seoul", "07-28T01:05:00Z", "07-28T01:10:00Z", 2],
    ["focus", "Asia/Seoul", "07-28T02:00:00Z", "07-28T02:30:00Z", 1],
  ] as const) {
    const found = await named(name, zone, after, before);
    check(
      found.length === expected,
      `${name} after ${after}: ${JSON.stringify(found)}`,
    );
  }
  const [flight] = await named(
    "flight",
    "Etc/UTC",
    "07-02T18:30:00Z",
    "07-02T19:00:00Z",
  );
  check(
    flight!.duration === "PT6H" &&
      flight!.utc_start === "2027-07-02T13:00:00Z" &&
      flight!.utc_end === "2027-07-02T19:00:00Z",
    `the second flight: ${JSON.stringify(flight)}`,
  );
  const [briefing] = await named(
    "briefing",
    "Asia/Seoul",
    "07-19T23:00:00Z",
    "07-19T23:30:00Z",
  );
  check(
    briefing!.all_day &&
      briefing!.time_zone === null &&
      briefing!.start === "2027-07-20T00:00:00" &&
      briefing!.duration === "P1D" &&
      briefing!.utc_start === "2027-07-19T15:00:00Z" &&
      briefing!.utc_end === "2027-07-20T15:00:00Z",
    `a date that alone is all-day: ${JSON.stringify(briefing)}`,
  );
  await until("the text of another date in the search index", async () =>
    (
      await named("standup", "Etc/UTC", "07-12T09:00:00Z", "07-12T10:00:00Z", {
        text: "pomelo",
      })
    ).length
      ? true
      : undefined,
  );
  const retreat = async (after: string, before: string) =>
    (await named("retreat", "Asia/Seoul", after, before)).map((event) => [
      event.all_day,
      event.time_zone,
      event.utc_start,
      event.utc_end,
    ]);
  const allDay = [true, null, "2027-07-05T15:00:00Z", "2027-07-06T15:00:00Z"];
  const own = [
    false,
    "Asia/Seoul",
    "2027-07-06T01:00:00Z",
    "2027-07-06T02:00:00Z",
  ];
  const changed = [
    await retreat("07-06T10:30:00+09:00", "07-06T10:40:00+09:00"),
    await retreat("07-06T15:00:00+09:00", "07-06T15:10:00+09:00"),
  ];
  check(
    isDeepStrictEqual(changed, [[allDay, own], [allDay]]),
    `Stalwart 0.15 keeps the all-day date beside the changed one: ${JSON.stringify(changed)}`,
  );
  const [meeting] = (
    await named(
      "retreat",
      "Asia/Seoul",
      "07-06T10:30:00+09:00",
      "07-06T10:40:00+09:00",
    )
  ).filter((event) => !event.all_day);
  const read = await call("pim_get_event", { event_id: meeting!.event_id });
  check(
    read.time_zone === "Asia/Seoul" &&
      read.utc_start === "2027-07-06T01:00:00Z",
    `a changed date read alone: ${JSON.stringify(read)}`,
  );

  const paged: string[] = [];
  let pages = 0;
  for (let cursor: string | null | undefined; cursor !== null; pages += 1) {
    const page: Result = await call("pim_search_events", {
      after: "2027-07-01T09:00:00+09:00",
      before: "2027-07-02T18:30:00+09:00",
      time_zone: "Asia/Seoul",
      limit: 1,
      ...(cursor ? { cursor } : {}),
    });
    for (const event of page.items)
      if (event.title.startsWith(marker))
        paged.push(`${event.title.split(" ").at(-1)} ${event.utc_start}`);
    cursor = page.next_cursor;
  }
  const expected = [
    "floating 2027-07-01T00:00:00Z",
    "floating 2027-07-02T00:00:00Z",
    "flight 2027-07-01T13:00:00Z",
    "utc 2027-07-01T09:00:00Z",
    "utc 2027-07-02T09:00:00Z",
  ];
  check(
    isDeepStrictEqual(paged.toSorted(), expected.toSorted()) &&
      pages > expected.length,
    `${pages} pages: ${paged.join()}`,
  );
  const year = await between(
    "Asia/Seoul",
    "01-01T00:00:00+09:00",
    "12-31T23:59:59+09:00",
  );
  check(year.length > paged.length, "a range of a whole year");
  for (const name of ["utc", "floating", "flight", "night", "retreat"])
    await caldav(`${marker}-${name}`);

  const { event_id: dose } = early;
  await rejected("longer than zero", "pim_update_event", {
    event_id: dose,
    duration: "PT0S",
  });
  await jmap("CalendarEvent/set", { update: { [dose]: { duration: "PT0S" } } });
  const doseIn = async (after: string, before: string) =>
    (
      await between(
        "Asia/Seoul",
        `06-01T${after}:00+09:00`,
        `06-01T${before}:00+09:00`,
      )
    ).filter((event) => event.title === `${marker} early`).length;
  const { list: doses } = await jmap("CalendarEvent/get", {
    ids: [dose],
    properties: ["utcEnd"],
  });
  check(
    doses[0].utcEnd === "2027-06-01T14:59:59Z" &&
      (await doseIn("08:10", "08:20")) === 1 &&
      (await doseIn("15:00", "15:30")) === 0,
    `Stalwart 0.15 lets an event without a length last until midnight: ${JSON.stringify(doses)}`,
  );
  await call("pim_delete_event", { event_id: dose });

  const dates = async (id: string) =>
    (await calendarFile(id))
      .filter((line) =>
        /^(DT(START|END)|DURATION|RRULE|RECURRENCE-ID|SHOW-)/.test(line),
      )
      .toSorted()
      .join();
  const isDated = async (date: string, length: string) => {
    const found = await dates(uid);
    check(
      found === `DTSTART;VALUE=DATE:${date},DURATION:${length}`,
      `a date in the calendar file: ${found}`,
    );
  };
  await isDated("20270601", "P1D");
  await call("pim_update_event", { event_id, description: "Bring card" });
  await isDated("20270601", "P1D");
  check((await between(...eight))[0]?.all_day, "all-day after a change");
  await call("pim_update_event", {
    event_id,
    start: "2027-06-08T00:00:00",
    duration: "P2D",
  });
  await isDated("20270608", "P2D");
  const week = [
    "Asia/Seoul",
    "06-07T00:00:00+09:00",
    "06-14T00:00:00+09:00",
  ] as const;
  check((await days(...week)) === "06-08", "moved");
  await call("pim_update_event", {
    event_id,
    start: "2027-06-08T09:00:00",
    duration: "PT1H",
    time_zone: "Asia/Seoul",
    all_day: false,
  });
  check(
    (await dates(uid)).startsWith(
      "DTSTART;TZID=Asia/Seoul:20270608T090000,DURATION:PT1H",
    ),
    `a time in the calendar file: ${await dates(uid)}`,
  );
  await call("pim_update_event", {
    event_id,
    start: "2027-06-08T00:00:00",
    duration: "P1D",
    all_day: true,
  });
  await isDated("20270608", "P1D");
  await call("pim_delete_event", { event_id });

  const phone = `${marker}-leave`;
  const component = (...lines: string[]) => [
    "BEGIN:VEVENT",
    `UID:${phone}`,
    "DTSTAMP:20270101T000000Z",
    `SUMMARY:${title}`,
    ...lines,
    "END:VEVENT",
  ];
  const series = component(
    "DTSTART;VALUE=DATE:20270608",
    "DTEND;VALUE=DATE:20270609",
    "RRULE:FREQ=DAILY;COUNT=3",
  );
  const movedDate = component(
    "RECURRENCE-ID;VALUE=DATE:20270609",
    "DTSTART;VALUE=DATE:20270612",
    "DTEND;VALUE=DATE:20270613",
  );
  const storeLeave = (...components: string[][]) =>
    caldav(
      phone,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//phone//EN",
        ...components.flat(),
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
  const stored = async () =>
    (await between(...week)).find((event) => event.title === title)!
      .base_event_id;
  await storeLeave(series, movedDate);
  const leave = await stored();
  const file = await dates(phone);
  for (const change of [
    { start: "2027-06-15T00:00:00" },
    { all_day: false, time_zone: "Asia/Seoul" },
    { recurrence: null },
  ])
    await refused("EXCEPTIONS_REFUSED", "pim_update_event", {
      event_id: leave,
      ...change,
    });
  await call("pim_update_event", { event_id: leave, description: "Rest" });
  check((await dates(phone)) === file, "every date in the file stays");
  check(
    (await days(...week)) === "06-08,06-10,06-12",
    `the moved date stays: ${await days(...week)}`,
  );
  await jmap("CalendarEvent/set", {
    update: { [leave]: { start: "2027-06-15T00:00:00" } },
  });
  const june = ["Asia/Seoul", "06-07T00:00:00Z", "06-21T00:00:00Z"] as const;
  check(
    (await days(...june)) === "06-12,06-15,06-16,06-17",
    `Stalwart 0.15 leaves a date that was moved alone behind: ${await days(...june)}`,
  );
  await storeLeave(movedDate, series);
  await refused("EXCEPTIONS_REFUSED", "pim_update_event", {
    event_id: await stored(),
    description: "Rest",
  });
  const guest = component(
    "RECURRENCE-ID;VALUE=DATE:20270609",
    "DTSTART;VALUE=DATE:20270609",
    "DTEND;VALUE=DATE:20270610",
    "ORGANIZER:mailto:boss@example.com",
    "ATTENDEE:mailto:ada@example.com",
  );
  for (const [first, second] of [
    [series, guest],
    [guest, series],
  ] as const) {
    await storeLeave(first, second);
    const event_id = await stored();
    for (const change of [{ title: "x" }, { calendar_id }])
      await refused("PARTICIPANTS_REFUSED", "pim_update_event", {
        event_id,
        ...change,
      });
    await refused("PARTICIPANTS_REFUSED", "pim_delete_event", { event_id });
  }

  await storeLeave(series);
  const work = `/dav/cal/${encodeURIComponent(user)}/${marker}-work/`;
  const inWork = (method: string, path = "", body?: string) =>
    fetch(`${stalwart}${work}${path}`, {
      method,
      headers: { authorization, "content-type": "text/calendar" },
      ...(body ? { body } : {}),
    });
  check((await inWork("MKCALENDAR")).ok, "a second calendar");
  const copy = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//phone//EN",
    ...series,
    ...movedDate,
    "END:VCALENDAR",
    "",
  ].join("\r\n");
  check((await inWork("PUT", "copy.ics", copy)).ok, "a copy with one UID");
  const { items: calendars } = await call("pim_list_calendars");
  const other = calendars.find(
    (calendar: Result) => calendar.calendar_id !== calendar_id,
  );
  const [there] = await between(...week, { calendar_id: other.calendar_id });
  check(there, "the copy is an event of its own");
  for (const event_id of [there.base_event_id, await stored()])
    await refused("EXCEPTIONS_REFUSED", "pim_update_event", {
      event_id,
      start: "2027-06-15T00:00:00",
    });
  check((await inWork("DELETE")).ok, "the second calendar removed");
  await call("pim_update_event", {
    event_id: await stored(),
    start: "2027-06-09T00:00:00",
  });
  check((await days(...week)) === "06-09,06-10,06-11", "a series without one");
  await caldav(phone);
});

/** The local starts of a series between two dates, as a search shows them. */
async function startsOf(seriesId: string, after: string, before: string) {
  const { items } = await call("pim_search_events", {
    after: `${after}T00:00:00Z`,
    before: `${before}T00:00:00Z`,
    time_zone: "Etc/UTC",
    limit: 100,
  });
  return items
    .filter((event: Result) => event.base_event_id === seriesId)
    .map((event: Result) => event.start.slice(0, 16));
}

const minutes = (event: Result) =>
  event.reminders.map((one: Result) => [one.action, one.minutes_before_start]);

await step("recurring events and reminders", async () => {
  const calendar_id = (await call("pim_list_calendars")).items[0].calendar_id;
  const make = async (name: string, fields: Result) =>
    call("pim_create_event", {
      calendar_id,
      title: `${marker} ${name}`,
      time_zone: "Asia/Seoul",
      duration: "PT1H",
      ...fields,
    });
  const occurrences = async (name: string) =>
    (
      await call("pim_search_events", {
        after: "2030-06-01T00:00:00Z",
        before: "2031-01-01T00:00:00Z",
        time_zone: "Etc/UTC",
        limit: 100,
      })
    ).items.filter((event: Result) => event.title === `${marker} ${name}`);
  const starts = async (name: string) =>
    (await occurrences(name))
      .map((event: Result) => event.start.slice(5, 16))
      .join();
  const has = (file: string[], lines: string[]) => {
    for (const line of lines)
      check(file.includes(line), `${line} in ${JSON.stringify(file)}`);
  };

  const weekly = await make("standup", {
    start: "2030-06-03T09:30:00",
    recurrence: { frequency: "weekly", by_day: ["mo", "we"], count: 3 },
    reminders: [15, 0],
  });
  check(
    (await starts("standup")) === "06-03T09:30,06-05T09:30,06-10T09:30",
    `three occurrences: ${await starts("standup")}`,
  );
  const [, second] = await occurrences("standup");
  const read = await call("pim_get_event", { event_id: second.event_id });
  check(
    JSON.stringify(minutes(read)) === '[["display",15],["display",0]]' &&
      read.recurrence_rules[0].count === 3,
    `the rule and the reminders: ${JSON.stringify(read)}`,
  );
  has(await calendarFile(weekly.uid), [
    "RRULE:FREQ=WEEKLY;COUNT=3;BYDAY=MO,WE",
    "ACTION:DISPLAY",
    "TRIGGER:-PT15M",
    "TRIGGER:PT0S",
    "DESCRIPTION:Reminder",
  ]);

  const event_id = weekly.event_id;
  await refused("RECURRENCE_REFUSED", "pim_update_event", {
    event_id,
    start: "2030-06-04T09:30:00",
  });
  await call("pim_update_event", { event_id, start: "2030-06-03T10:30:00" });
  check(
    (await starts("standup")) === "06-03T10:30,06-05T10:30,06-10T10:30",
    "the series moved to another hour",
  );
  const replaced = await call("pim_update_event", {
    event_id,
    start: "2030-06-04T10:30:00",
    recurrence: { frequency: "weekly", interval: 2, until: "2030-07-02" },
    reminders: [30, 0],
  });
  check(
    replaced.replaced_recurrence_rule.byDay.length === 2 &&
      !replaced.other_reminders &&
      (await starts("standup")) === "06-04T10:30,06-18T10:30,07-02T10:30",
    `a new rule: ${await starts("standup")}`,
  );
  check(
    JSON.stringify(
      minutes(await call("pim_get_event", { event_id })).toSorted(),
    ) === '[["display",0],["display",30]]',
    "one reminder replaced",
  );
  await call("pim_update_event", { event_id, recurrence: null, reminders: [] });
  const ended = await call("pim_get_event", { event_id });
  check(
    ended.recurrence_rules.length === 0 &&
      ended.reminders.length === 0 &&
      (await starts("standup")) === "06-04T10:30",
    "no recurrence and no reminder",
  );
  await call("pim_update_event", { event_id, reminders: [5] });
  check(
    JSON.stringify(minutes(await call("pim_get_event", { event_id }))) ===
      '[["display",5]]',
    "a first reminder",
  );

  for (const [name, start, recurrence, expected] of [
    [
      "second tuesday",
      "2030-06-11T09:30:00",
      { frequency: "monthly", by_day: ["2tu"], count: 3 },
      "06-11T09:30,07-09T09:30,08-13T09:30",
    ],
    [
      "last friday",
      "2030-06-28T09:30:00",
      { frequency: "monthly", by_day: ["-1fr"], count: 3 },
      "06-28T09:30,07-26T09:30,08-30T09:30",
    ],
    [
      "last day",
      "2030-06-30T09:30:00",
      { frequency: "monthly", by_month_day: [-1], count: 3 },
      "06-30T09:30,07-31T09:30,08-31T09:30",
    ],
    [
      "day 31",
      "2030-08-31T09:30:00",
      { frequency: "monthly", count: 3 },
      "08-31T09:30,10-31T09:30,12-31T09:30",
    ],
  ] as const) {
    const { event_id } = await make(name, { start, recurrence });
    check((await starts(name)) === expected, `${name}: ${await starts(name)}`);
    await call("pim_delete_event", { event_id });
  }

  const days = await make("camp", {
    start: "2030-06-03T00:00:00",
    duration: "P1D",
    all_day: true,
    time_zone: undefined,
    recurrence: { frequency: "daily", until: "2030-06-05" },
  });
  check((await occurrences("camp")).length === 3, "the last date is included");
  has(await calendarFile(days.uid), [
    "DTSTART;VALUE=DATE:20300603",
    "DURATION:P1D",
    "RRULE:FREQ=DAILY;COUNT=3",
  ]);
  await call("pim_update_event", {
    event_id: days.event_id,
    start: "2030-06-04T00:00:00",
    description: "Bring a tent",
  });
  has(await calendarFile(days.uid), [
    "DTSTART;VALUE=DATE:20300604",
    "RRULE:FREQ=DAILY;COUNT=3",
  ]);
  const { items: morning } = await call("pim_search_events", {
    after: "2030-06-06T08:00:00+09:00",
    before: "2030-06-06T08:30:00+09:00",
    time_zone: "Asia/Seoul",
  });
  check(
    morning.length === 1 &&
      morning[0].start === "2030-06-06T00:00:00" &&
      morning[0].all_day &&
      morning[0].time_zone === null,
    `the last day of an all-day series: ${JSON.stringify(morning)}`,
  );
  await call("pim_update_event", {
    event_id: days.event_id,
    recurrence: { frequency: "weekly", count: 2 },
  });
  check(
    (await starts("camp")) === "06-04T00:00,06-11T00:00",
    `a new rule for days: ${await starts("camp")}`,
  );

  await jmap("CalendarEvent/set", {
    update: {
      [event_id]: {
        timeZone: "America/Santiago",
        recurrenceRule: { frequency: "weekly", byDay: [{ day: "mo" }] },
      },
    },
  });
  check(
    (await starts("standup")).startsWith("06-10T10:30"),
    "Stalwart 0.15 leaves out a start that its rule does not name",
  );
  await jmap("CalendarEvent/set", {
    update: {
      [event_id]: {
        recurrenceRule: { frequency: "daily", until: "2031-04-05T23:59:59" },
      },
    },
  });
  const [endless] = (await call("pim_get_event", { event_id }))
    .recurrence_rules;
  check(
    endless.frequency === "daily" && !endless.until,
    "Stalwart 0.15 drops an end at a local time that happens twice",
  );
  await call("pim_delete_event", { event_id });
  await call("pim_delete_event", { event_id: days.event_id });
});

await step("every date of a series", async () => {
  const calendar_id = (await call("pim_list_calendars")).items[0].calendar_id;
  const event = { calendar_id, title: `${marker} dates`, duration: "PT1H" };
  const make = async (fields: Result) => {
    const made = await call("pim_create_event", {
      ...event,
      time_zone: "Asia/Seoul",
      ...fields,
    });
    check(!made.unconfirmed_dates, `the last date: ${JSON.stringify(made)}`);
    return made;
  };
  const remove = (event_id: string) => call("pim_delete_event", { event_id });

  for (const [time_zone, time] of [
    ["Asia/Seoul", "20:00"],
    ["Asia/Seoul", "07:00"],
    ["America/New_York", "20:00"],
    ["America/New_York", "03:00"],
  ] as const) {
    const { event_id, uid } = await make({
      time_zone,
      start: `2027-01-05T${time}:00`,
      recurrence: { frequency: "daily", until: "2027-01-07" },
    });
    const starts = await startsOf(event_id, "2027-01-04", "2027-01-12");
    check(
      starts.join() ===
        ["05", "06", "07"].map((d) => `2027-01-${d}T${time}`).join(),
      `until is the last date at ${time} in ${time_zone}: ${starts}`,
    );
    check(
      (await calendarFile(uid)).includes("RRULE:FREQ=DAILY;COUNT=3"),
      "other clients read the same dates",
    );
    await remove(event_id);
  }

  for (const [recurrence, last, years] of [
    [{ frequency: "yearly" }, "2157-01-01", [1, 6, 30, 60, 130]],
    [{ frequency: "yearly", interval: 2 }, "2157-01-01", [2, 6, 30, 60, 130]],
    [{ frequency: "monthly" }, "2157-01-01", [1, 6, 30, 60, 130]],
    [{ frequency: "monthly", interval: 6 }, "2157-01-01", [1, 6, 30, 60, 130]],
    [{ frequency: "weekly", interval: 3 }, "2156-12-31", [1, 6, 30, 60]],
    [{ frequency: "weekly" }, "2084-06-23", [1, 6, 30, 57]],
    [{ frequency: "daily" }, "2035-03-19", [1, 6, 8]],
  ] as const) {
    const name = JSON.stringify(recurrence);
    const { event_id, last_date } = await make({
      start: "2027-01-01T09:00:00",
      recurrence,
    });
    check(last_date === last, `${name} ends on ${last_date}`);
    for (const year of years) {
      const found = await startsOf(
        event_id,
        `${2027 + year}-01-01`,
        `${2027 + year}-02-01`,
      );
      check(found.length > 0, `${name} after ${year} years`);
    }
    const ending = await startsOf(
      event_id,
      `${last.slice(0, 8)}01`,
      new Date(Date.parse(last) + 40 * 86_400_000).toISOString().slice(0, 10),
    );
    check(ending.at(-1) === `${last}T09:00`, `the last date of ${name}`);
    await remove(event_id);
  }
  await refused("RECURRENCE_TOO_LONG", "pim_create_event", {
    ...event,
    time_zone: "Asia/Seoul",
    start: "2027-01-01T09:00:00",
    recurrence: { frequency: "daily", until: "2035-03-20" },
  });

  const mixed = await make({
    start: "2030-04-01T09:00:00",
    recurrence: { frequency: "monthly", by_day: ["mo", "1fr"], count: 7 },
  });
  check(
    (await startsOf(mixed.event_id, "2030-03-01", "2030-06-01"))
      .map((start: string) => start.slice(5, 10))
      .join() === "04-01,04-05,04-08,04-15,04-22,04-29,05-03",
    "every monday and the first friday",
  );
  await remove(mixed.event_id);

  const night = {
    start: "2027-03-11T01:30:00",
    time_zone: "America/New_York",
  };
  const clash = await refused("CLOCK_CHANGE_REFUSED", "pim_create_event", {
    ...event,
    ...night,
    recurrence: { frequency: "daily", count: 5 },
  });
  check(clash.date === "2027-03-14", "the date of the clock change");
  const before = await make({
    ...night,
    recurrence: { frequency: "daily", count: 2 },
  });
  await jmap("CalendarEvent/set", {
    update: {
      [before.event_id]: { recurrenceRule: { frequency: "daily", count: 5 } },
    },
  });
  check(
    (await startsOf(before.event_id, "2027-03-10", "2027-03-12")).length ===
      1 &&
      (await startsOf(before.event_id, "2027-03-10", "2027-03-17")).length ===
        0,
    "Stalwart 0.15 hides a series of which one date ends when the clocks change",
  );
  await remove(before.event_id);
});

await step("events of other clients", async () => {
  const range = {
    after: "2030-04-01T00:00:00Z",
    before: "2030-04-30T00:00:00Z",
    time_zone: "Etc/UTC",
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
    { recurrence: { frequency: "weekly" } },
    { recurrence: null },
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

  const alarm = (...lines: string[]) => [
    "BEGIN:VALARM",
    ...lines,
    "END:VALARM",
  ];
  const others = [
    alarm("ACTION:AUDIO", "TRIGGER:-PT15M"),
    alarm("ACTION:DISPLAY", "DESCRIPTION:Over", "TRIGGER;RELATED=END:-PT5M"),
    alarm("ACTION:NONE", "TRIGGER;VALUE=DATE-TIME:19760401T005545Z"),
    alarm("ACTION:DISPLAY", "TRIGGER:-PT15M", "REPEAT:2", "DURATION:PT5M"),
    alarm("ACTION:DISPLAY", "TRIGGER;RELATED=END:PT0S"),
  ];
  await store("reminders", [
    "VEVENT",
    ...hour("20300409"),
    ...alarm(
      "ACTION:DISPLAY",
      "DESCRIPTION:Leave now",
      "TRIGGER:-P1DT1H",
      "X-WR-ALARMUID:synthetic",
    ),
    ...alarm("ACTION:DISPLAY", "DESCRIPTION:Now", "TRIGGER:PT0S"),
    ...others.flat(),
  ]);
  const [reminded] = await listed("reminders");
  check(
    JSON.stringify(
      minutes(await call("pim_get_event", { event_id: reminded.event_id })),
    ) ===
      '[["display",1500],["display",0],["audio",15],["display",null],["none",null],["display",15],["display",null]]',
    "reminders of another client",
  );
  const kept = await call("pim_update_event", {
    event_id: reminded.event_id,
    reminders: [1500, 10],
  });
  check(
    kept.other_reminders.length === 5 &&
      kept.other_reminders[3].other_properties.join() ===
        "repeat: 2,duration: PT5M" &&
      kept.other_reminders[4].trigger.relativeTo === "end",
    `the others are named: ${JSON.stringify(kept)}`,
  );
  const file = (await calendarFile(`${marker}-reminders`)).join("\n");
  for (const line of [
    "DESCRIPTION:Leave now",
    "TRIGGER:-P1DT1H",
    "X-WR-ALARMUID:synthetic",
    "TRIGGER:-PT10M",
    ...others.flat(),
  ])
    check(file.includes(line), `${line} in ${file}`);
  check(!file.includes("DESCRIPTION:Now"), "a reminder not named is gone");

  // Stalwart sends an email reminder as mail to the account itself.
  const soon = (seconds: number) =>
    new Date(Date.now() + 3_600_000 + seconds * 1000)
      .toISOString()
      .slice(0, 19);
  const inMail = (seconds: number) => [
    `DTSTART:${soon(seconds).replaceAll(/[-:]/g, "")}Z`,
    "DURATION:PT1H",
  ];
  // A search for words depends on the language that Stalwart detects in the random marker.
  const mails = async (name: string) => {
    const { ids } = await jmap("Email/query", {
      filter: { inMailbox: roles.inbox },
      sort: [{ property: "receivedAt", isAscending: false }],
      limit: 50,
    });
    const { list } = await jmap("Email/get", { ids, properties: ["subject"] });
    return list.filter((email: Result) =>
      email.subject?.includes(`${marker} ${name}`),
    ).length;
  };
  await store("mailed", [
    "VEVENT",
    ...hour("20300410"),
    ...alarm(
      "ACTION:EMAIL",
      `SUMMARY:${marker} mailed`,
      "DESCRIPTION:x",
      "TRIGGER:-PT1H",
    ),
  ]);
  const [mailed] = await listed("mailed");
  for (const change of [
    { start: "2030-04-11T01:00:00" },
    { duration: "PT2H" },
    { time_zone: "Asia/Seoul" },
    { recurrence: { frequency: "daily" } },
    { reminders: [] },
  ])
    await refused("EMAIL_REMINDER_REFUSED", "pim_update_event", {
      event_id: mailed.event_id,
      ...change,
    });
  await call("pim_update_event", {
    event_id: mailed.event_id,
    description: "Bring card",
  });
  const shown = await call("pim_create_event", {
    calendar_id,
    title: `${marker} shown to me@email.example`,
    description: "write to me@email.example",
    start: soon(3),
    time_zone: "Etc/UTC",
    duration: "PT1H",
    reminders: [60],
  });
  await store("texted", [
    "VEVENT",
    ...inMail(5),
    ...alarm(
      "ACTION:DISPLAY",
      "DESCRIPTION:write to me@email.example",
      "TRIGGER:-PT1H",
    ),
  ]);
  await jmap("CalendarEvent/set", {
    update: { [mailed.base_event_id]: { start: soon(8) } },
  });
  for (const name of ["texted", "mailed"])
    await until(`the mail of ${name}`, async () =>
      (await mails(name)) ? true : undefined,
    );
  check(
    (await mails("shown")) === 0,
    "a reminder of this server sends no mail",
  );
  await call("pim_delete_event", { event_id: shown.event_id });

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
  const oneDay = await calendarFile(`${marker}-one-day`);
  check(
    oneDay.includes("DTSTART;VALUE=DATE:20300407") &&
      oneDay.includes("DURATION:P1D") &&
      !oneDay.some((line) => /^(DTEND|SHOW-WITHOUT)/.test(line)),
    `a date in the file: ${JSON.stringify(oneDay)}`,
  );

  await store("date", ["VEVENT", "DTSTART;VALUE=DATE:20300408"]);
  const [date] = await listed("date");
  for (const event of [
    date,
    await call("pim_get_event", { event_id: date.event_id }),
  ])
    check(
      event.all_day &&
        event.time_zone === null &&
        event.start === "2030-04-08T00:00:00" &&
        event.duration === "P1D",
      `what the descriptions say of a date: ${JSON.stringify(event)}`,
    );

  const idOf = async (name: string): Promise<string> =>
    (
      await jmap("CalendarEvent/get", { ids: null, properties: ["title"] })
    ).list.find((entry: Result) => entry.title === `${marker} ${name}`).id;

  await store("range", [
    "VEVENT",
    "DTSTART;VALUE=DATE:20300408",
    "DTEND;VALUE=DATE:20300409",
  ]);
  for (const name of ["date", "range"]) {
    const [{ event_id }] = await listed(name);
    if (name === "range")
      await call("pim_update_event", { event_id, description: "Renamed" });
    const times = {
      start: "2030-04-09T10:00:00",
      duration: "PT1H",
      time_zone: "Asia/Seoul",
    };
    await refused("ALL_DAY_REFUSED", "pim_update_event", {
      event_id,
      ...times,
    });
    await call("pim_update_event", { event_id, ...times, all_day: false });
    const file = await calendarFile(`${marker}-${name}`);
    for (const line of [
      "DTSTART;TZID=Asia/Seoul:20300409T100000",
      "DURATION:PT1H",
    ])
      check(file.includes(line), `${line} in ${JSON.stringify(file)}`);
    check(
      !file.some((line) => line.startsWith("DTEND")),
      `${name} has one end: ${JSON.stringify(file)}`,
    );
  }

  await store("open", ["VEVENT", "DTSTART:20300408T090000Z"]);
  const [open] = await listed("open");
  check(
    open.utc_end === "2030-04-08T23:59:59Z" &&
      (await call("pim_get_event", { event_id: open.base_event_id }))
        .duration === null,
    "Stalwart 0.15 shows an event without an end until the end of its day",
  );

  await store("flight", [
    "VEVENT",
    "DTSTART;TZID=America/New_York:20300109T090000",
    "DTEND;TZID=America/Los_Angeles:20300109T120000",
  ]);
  const flight = await idOf("flight");
  const weekLater = async () =>
    (
      await call("pim_search_events", {
        after: "2030-01-16T18:00:00Z",
        before: "2030-01-16T18:30:00Z",
        time_zone: "America/New_York",
      })
    ).items.length;
  await refused("RECURRENCE_REFUSED", "pim_update_event", {
    event_id: flight,
    recurrence: { frequency: "weekly", count: 2 },
  });
  const weeklyRule = (recurrenceRule: Result | null) =>
    jmap("CalendarEvent/set", { update: { [flight]: { recurrenceRule } } });
  await weeklyRule({ frequency: "weekly", count: 2 });
  check(
    (await startsOf(flight, "2030-01-15", "2030-01-18")).length === 1 &&
      (await weekLater()) === 1,
    "the later dates of a flight end when it lands",
  );
  await weeklyRule(null);
  await call("pim_update_event", {
    event_id: flight,
    all_day: true,
    start: "2030-04-08T00:00:00",
    duration: "P1D",
  });
  const flown = (await calendarFile(`${marker}-flight`)).filter((line) =>
    /^(DTSTART|DTEND|DURATION|SHOW-WITHOUT)/.test(line),
  );
  check(
    flown.sort().join() === "DTSTART;VALUE=DATE:20300408,DURATION:P1D",
    `only a date is left: ${flown.join()}`,
  );
  const night = "TZID=America/New_York:20301103T";
  for (const [name, ...lines] of [
    ["kept-start", `DTSTART;${night}013000`, "DURATION:PT1H"],
    ["kept-end", `DTSTART;${night}003000`, `DTEND;${night}013000`],
    ["same-end", ...hour("20300409").slice(0, 1), "DTEND:20300409T010000Z"],
  ] as const) {
    await store(name, ["VEVENT", ...lines]);
    const event_id = await idOf(name);
    const start = "2030-04-09T08:00:00";
    await refused("TIME_REFUSED", "pim_update_event", { event_id, start });
    await refused("TIME_REFUSED", "pim_update_event", {
      event_id,
      start,
      duration: "PT2H",
      all_day: false,
    });
    await call("pim_update_event", {
      event_id,
      start,
      duration: "PT2H",
      time_zone: "Europe/Paris",
    });
    const times = (await calendarFile(`${marker}-${name}`)).filter((line) =>
      /^(DTSTART|DTEND|DURATION)/.test(line),
    );
    check(
      times.sort().join() ===
        "DTSTART;TZID=Europe/Paris:20300409T080000,DURATION:PT2H",
      `${name} has one start and one end: ${times.join()}`,
    );
    check((await listed(name)).length === 1, `${name} is found by its date`);
  }

  await store("utc-end", [
    "VEVENT",
    "DTSTART;TZID=America/New_York:20301102T090000",
    "DTEND:20301103T063000Z",
  ]);
  const utcEnd = await idOf("utc-end");
  const endOf = async () =>
    (await calendarFile(`${marker}-utc-end`)).find((line) =>
      line.startsWith("DTEND"),
    );
  await refused("TIME_REFUSED", "pim_update_event", {
    event_id: utcEnd,
    description: "Bring card",
  });
  check((await endOf()) === "DTEND:20301103T063000Z", "the end stays");
  await call("pim_update_event", {
    event_id: utcEnd,
    start: "2030-11-02T13:00:00",
    time_zone: "Etc/UTC",
  });
  check((await endOf()) === "DTEND:20301103T063000Z", "the same end in UTC");
  await jmap("CalendarEvent/set", {
    update: {
      [utcEnd]: { start: "2030-11-02T09:00:00", timeZone: "America/New_York" },
    },
  });
  check(
    (await endOf()) === "DTEND;TZID=America/New_York:20301103T013000",
    "Stalwart 0.15 writes an end that comes twice",
  );

  const early = "TZID=America/New_York:203003";
  await store("cancelled", [
    "VEVENT",
    `DTSTART;${early}09T013000`,
    "DURATION:PT15M",
    "RRULE:FREQ=DAILY;COUNT=3",
    `EXDATE;${early}10T013000`,
  ]);
  await store("twice-a-day", [
    "VEVENT",
    `DTSTART;${early}09T133000`,
    "DURATION:PT15M",
    "RRULE:FREQ=DAILY;BYHOUR=1,13;COUNT=4",
  ]);
  const cancelledSeries = await idOf("cancelled");
  await call("pim_update_event", {
    event_id: cancelledSeries,
    duration: "PT1H",
  });
  check(
    (await startsOf(cancelledSeries, "2030-03-08", "2030-03-13")).join() ===
      "2030-03-09T01:30,2030-03-11T01:30",
    "a cancelled date does not count",
  );
  await refused("RECURRENCE_REFUSED", "pim_update_event", {
    event_id: await idOf("twice-a-day"),
    duration: "PT1H",
  });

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

await step("tasks", async () => {
  const calendar_id = (await call("pim_list_calendars")).items[0].calendar_id;
  const make = async (name: string, fields: Result = {}) => {
    const made = await call("pim_create_task", {
      calendar_id,
      title: `${marker} ${name}`,
      ...fields,
    });
    check(!made.incomplete_file, "the file is complete");
    return made;
  };
  const queried = async (uid: string, ...lines: string[]) => {
    const file = (await calendarQuery("VTODO"))
      .find((text) => text.includes(`UID:${uid}\n`))
      ?.split("\n");
    check(file, "the task in a calendar query");
    for (const line of ["VERSION:2.0", ...lines])
      check(file.includes(line), `${line} in ${JSON.stringify(file)}`);
    return file;
  };
  const names = async (input: Result = {}) => {
    const { items, complete } = await call("pim_list_tasks", {
      limit: 100,
      time_zone: "Etc/UTC",
      ...input,
    });
    check(complete, "every task was read");
    return items
      .filter((task: Result) => task.title.startsWith(marker))
      .map((task: Result) => task.title.slice(marker.length + 1))
      .join();
  };

  const timed = await make("timed", {
    due: "2030-03-08T10:00:00",
    description: "Form 12",
    priority: 1,
  });
  const dated = await make("dated", { due: "2030-03-07" });
  const undated = await make("undated");
  await queried(
    timed.uid,
    "DUE;TZID=Asia/Seoul:20300308T100000",
    "STATUS:NEEDS-ACTION",
    "DESCRIPTION:Form 12",
    "PRIORITY:1",
  );
  await queried(dated.uid, "DUE;VALUE=DATE:20300307");
  await queried(undated.uid);

  const stored: string[] = [];
  const phone = async (name: string, ...lines: string[]) => {
    const uid = `${marker}-${name}`;
    stored.push(uid);
    await caldav(
      uid,
      [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//phone//EN",
        "BEGIN:VTODO",
        `UID:${uid}`,
        "DTSTAMP:20300101T000000Z",
        `SUMMARY:${marker} ${name}`,
        ...lines,
        "END:VTODO",
        "END:VCALENDAR",
        "",
      ].join("\r\n"),
    );
    const { items } = await call("pim_list_tasks", { limit: 100 });
    const { task_id } = items.find(
      (task: Result) => task.title === `${marker} ${name}`,
    );
    return { uid, task_id };
  };
  const others = [
    "CATEGORIES:home,tax",
    "RELATED-TO:parent",
    "X-APPLE-SORT-ORDER:12",
  ];
  const alarm = (action: string) => [
    "BEGIN:VALARM",
    `ACTION:${action}`,
    "DESCRIPTION:Now",
    "TRIGGER:-PT15M",
    "END:VALARM",
  ];
  const reminder = await phone(
    "phone",
    "DTSTART;TZID=Asia/Seoul:20300309T090000",
    "DUE;TZID=Asia/Seoul:20300309T090000",
    "STATUS:NEEDS-ACTION",
    ...others,
    ...alarm("DISPLAY"),
  );
  const done = await phone(
    "done",
    "STATUS:COMPLETED",
    "COMPLETED:20300102T030000Z",
    "PERCENT-COMPLETE:100",
  );
  await phone("dropped", "DUE;VALUE=DATE:20300301", "STATUS:CANCELLED");
  check(
    /^dropped,dated,timed,phone,(undated,done|done,undated)$/.test(
      await names(),
    ),
    `by due: ${await names()}`,
  );
  check(
    (await names({ sort: "progress" })) ===
      "dated,timed,phone,undated,dropped,done",
    `by progress: ${await names({ sort: "progress" })}`,
  );
  check(
    (await names({ calendar_id, progress: ["needs-action", "in-process"] })) ===
      "dated,timed,phone,undated",
    "open tasks",
  );
  check(
    (await names({
      due_after: "2030-03-07T00:00:00Z",
      due_before: "2030-03-08T01:00:01Z",
    })) === "dated,timed",
    "tasks due in a range",
  );
  for (const [time_zone, expected] of [
    // The time zone of the setting.
    [undefined, "dropped,dated"],
    ["Asia/Seoul", "dropped,dated"],
    ["Etc/UTC", "dropped"],
  ] as const)
    check(
      (await names({
        due_before: "2030-03-07T08:00:00+09:00",
        time_zone,
      })) === expected,
      `a date begins at midnight in ${time_zone}`,
    );
  const read = async (task_id: string) => call("pim_get_task", { task_id });
  const first = await read(done.task_id);
  check(
    first.progress === "completed" &&
      first.completed_at === "2030-01-02T03:00:00Z",
    "completed on the phone",
  );

  for (const { task_id, uid } of [timed, dated, undated, reminder]) {
    const { completed_at } = await call("pim_complete_task", { task_id });
    const file = await queried(
      uid,
      "STATUS:COMPLETED",
      "PERCENT-COMPLETE:100",
      `COMPLETED:${completed_at.replaceAll(/[-:]/g, "")}`,
    );
    if (uid === reminder.uid)
      for (const line of [...others, ...alarm("DISPLAY")])
        check(file.includes(line), `${line} in ${JSON.stringify(file)}`);
    check((await read(task_id)).completed_at === completed_at, "completed");
    check(
      (await call("pim_complete_task", { task_id })).completed_at ===
        completed_at,
      "completed once",
    );
    await call("pim_update_task", { task_id, progress: "in-process" });
    const opened = await queried(uid, "STATUS:IN-PROCESS");
    check(
      !opened.some((line) => /^(COMPLETED|PERCENT-COMPLETE)/.test(line)),
      `opened again: ${JSON.stringify(opened)}`,
    );
  }

  await call("pim_update_task", {
    task_id: reminder.task_id,
    title: `${marker} moved`,
    due: "2030-03-10",
    progress: "needs-action",
  });
  const moved = await queried(
    reminder.uid,
    "DTSTART;VALUE=DATE:20300310",
    "DUE;VALUE=DATE:20300310",
    "STATUS:NEEDS-ACTION",
    ...others,
    ...alarm("DISPLAY"),
  );
  check(!moved.some((line) => line.includes("SHOW-WITHOUT")), "only dates");
  check((await read(reminder.task_id)).due === "2030-03-10", "due on a date");
  for (const { task_id, uid } of [dated, reminder, undated]) {
    await call("pim_update_task", {
      task_id,
      due: "2030-03-11T18:30:00",
      time_zone: "Europe/Paris",
    });
    await queried(uid, "DUE;TZID=Europe/Paris:20300311T183000");
    const { due, utc_due } = await read(task_id);
    check(
      due === "2030-03-11T18:30:00" && utc_due === "2030-03-11T17:30:00Z",
      `due at a time: ${due} ${utc_due}`,
    );
  }
  await queried(reminder.uid, "DTSTART;TZID=Europe/Paris:20300311T183000");
  await call("pim_update_task", {
    task_id: reminder.task_id,
    due: "2030-03-12T18:30:00",
  });
  await queried(reminder.uid, "DUE;TZID=Asia/Seoul:20300312T183000");
  await call("pim_update_task", {
    task_id: reminder.task_id,
    due: null,
    priority: null,
  });
  const cleared = await queried(reminder.uid, ...others);
  check(
    !cleared.some((line) => /^(DUE|DTSTART)/.test(line)),
    `no due: ${JSON.stringify(cleared)}`,
  );

  for (const [time_zone, line] of [
    ["UTC", "DUE:20300309T110000Z"],
    ["asia/seoul", "DUE;TZID=Asia/Seoul:20300309T110000"],
    ["Asia/Kolkata", "DUE;TZID=Asia/Calcutta:20300309T110000"],
  ] as const) {
    const fields = { due: "2030-03-09T11:00:00", time_zone };
    const zoned = await make("zoned", fields);
    await queried(zoned.uid, line);
    await call("pim_delete_task", { task_id: zoned.task_id });
  }
  const inUtc = await phone(
    "utc",
    "DTSTART:20300308T090000Z",
    "DUE:20300308T100000Z",
  );
  await call("pim_update_task", {
    task_id: inUtc.task_id,
    due: "2030-03-08T11:00:00",
    time_zone: "UTC",
  });
  await queried(inUtc.uid, "DTSTART:20300308T090000Z", "DUE:20300308T110000Z");
  await jmap("CalendarEvent/set", {
    update: { [inUtc.task_id]: { timeZone: "+09:00" } },
  });
  await queried(inUtc.uid, "DUE:20300308T110000");

  const started = await phone(
    "started",
    "DTSTART;VALUE=DATE:20300301",
    "DUE;VALUE=DATE:20300305",
  );
  await refused("START_REFUSED", "pim_update_task", {
    task_id: started.task_id,
    due: "2030-02-28",
  });
  await call("pim_update_task", {
    task_id: started.task_id,
    due: "2030-03-06",
  });
  await queried(
    started.uid,
    "DTSTART;VALUE=DATE:20300301",
    "DUE;VALUE=DATE:20300306",
  );

  const weekly = await phone(
    "weekly",
    "DTSTART:20300401T010000Z",
    "DUE:20300401T010000Z",
    "RRULE:FREQ=WEEKLY;COUNT=3",
  );
  check((await read(weekly.task_id)).repeats, "a task that repeats");
  const mailed = await phone(
    "mailed",
    "DUE:20300402T010000Z",
    ...alarm("EMAIL"),
  );
  const people = await phone(
    "people",
    "ORGANIZER:mailto:boss@example.com",
    "ATTENDEE:mailto:ada@example.com",
  );
  for (const [code, { task_id }] of [
    ["REPEATING_TASK_REFUSED", weekly],
    ["EMAIL_REMINDER_REFUSED", mailed],
    ["PARTICIPANTS_REFUSED", people],
  ] as const)
    await refused(code, "pim_update_task", { task_id, due: null });
  await refused("REPEATING_TASK_REFUSED", "pim_complete_task", {
    task_id: weekly.task_id,
  });
  await refused("PARTICIPANTS_REFUSED", "pim_delete_task", {
    task_id: people.task_id,
  });

  const daily = `${marker}-daily`;
  const { task_id: shared } = await phone(
    "daily",
    "DTSTART;VALUE=DATE:20300404",
    "DUE;VALUE=DATE:20300404",
    "RRULE:FREQ=DAILY;COUNT=3",
    "END:VTODO",
    "BEGIN:VTODO",
    `UID:${daily}`,
    "DTSTAMP:20300101T000000Z",
    `SUMMARY:${marker} daily`,
    "RECURRENCE-ID;VALUE=DATE:20300405",
    "DTSTART;VALUE=DATE:20300405",
    "DUE;VALUE=DATE:20300405",
    "ORGANIZER:mailto:boss@example.com",
  );
  check(!(await read(shared)).has_participants, "Stalwart shows no guest");
  await refused("PARTICIPANTS_REFUSED", "pim_update_task", {
    task_id: shared,
    title: "x",
  });
  await refused("PARTICIPANTS_REFUSED", "pim_delete_task", { task_id: shared });
  await caldav(daily);

  await phone("percent", "DUE:20300501T010000Z", "PERCENT-COMPLETE:100");
  await phone("half", "DUE:20300501T020000Z", "PERCENT-COMPLETE:50");
  const may = { due_after: "2030-05-01T00:00:00Z" };
  for (const [progress, name] of [
    ["completed", "percent"],
    ["in-process", "half"],
    ["needs-action", ""],
  ] as const)
    check(
      (await names({ ...may, progress: [progress] })) === name,
      `only a percentage: ${progress}`,
    );

  const inNewYork = "TZID=America/New_York:";
  for (const [name, due, utc_due, ...lines] of [
    [
      "length",
      "2030-06-08T11:00:00",
      "2030-06-08T11:00:00Z",
      "DTSTART:20300608T090000Z",
      "DURATION:PT2H",
    ],
    ["days", "2030-06-12", null, "DTSTART;VALUE=DATE:20300610", "DURATION:P2D"],
    [
      "twice",
      "2030-11-03T01:30:00",
      "2030-11-03T05:30:00Z",
      `DUE;${inNewYork}20301103T013000`,
    ],
    [
      "never",
      "2030-03-10T03:30:00",
      "2030-03-10T07:30:00Z",
      `DUE;${inNewYork}20300310T023000`,
    ],
    ["words", "tomorrow", null, "DUE:tomorrow"],
  ] as const) {
    const { uid, task_id } = await phone(name, ...lines);
    const task = await read(task_id);
    check(
      task.due === due && task.utc_due === utc_due,
      `the due of ${name}: ${task.due} ${task.utc_due}`,
    );
    if (utc_due)
      check(
        (
          await names({
            due_after: utc_due,
            due_before: utc_due.replace("0Z", "1Z"),
          })
        ).includes(name),
        `${name} by date`,
      );
    await call("pim_update_task", { task_id, priority: 1 });
    await queried(uid, "PRIORITY:1", ...lines);
    check((await read(task_id)).due === due, `the due of ${name} stays`);
    if (name === "length")
      await refused("START_REFUSED", "pim_update_task", { task_id, due: null });
  }
  await call("pim_update_task", {
    task_id: (await phone("twice", `DUE;${inNewYork}20301103T013000`)).task_id,
    due: "2030-11-04",
  });
  const later = await queried(`${marker}-twice`, "DUE;VALUE=DATE:20301104");
  check(later.filter((line) => line.startsWith("DUE")).length === 1, "one due");

  const second = [
    `DTSTART;${inNewYork}20301102T090000`,
    "DUE:20301103T063000Z",
  ];
  const { uid, task_id } = await phone("second", ...second);
  await refused("DUE_REFUSED", "pim_update_task", { task_id, priority: 1 });
  await refused("DUE_REFUSED", "pim_complete_task", { task_id });
  await queried(uid, ...second);
  await call("pim_update_task", {
    task_id,
    priority: 1,
    due: "2030-11-03T02:30:00",
    time_zone: "America/New_York",
  });
  await queried(uid, "PRIORITY:1", `DUE;${inNewYork}20301103T023000`);
  const chore = await phone("chore", ...second, "RRULE:FREQ=WEEKLY;COUNT=2");
  await refused("DUE_REFUSED", "pim_update_task", {
    task_id: chore.task_id,
    priority: 1,
  });
  const again = await phone("second", ...second);
  await jmap("CalendarEvent/set", {
    update: { [again.task_id]: { priority: 2 } },
  });
  check(
    !(await queried(uid, "PRIORITY:2")).some((line) => line.startsWith("DUE")),
    "Stalwart 0.15 drops a due that comes twice",
  );

  const { created } = await jmap("CalendarEvent/set", {
    create: {
      other: {
        "@type": "Task",
        uid: `${marker}-jmap`,
        calendarIds: { [calendar_id]: true },
        title: `${marker} jmap`,
      },
    },
  });
  check(
    (await calendarQuery("VTODO")).includes(""),
    "Stalwart 0.15 returns a task of another JMAP client empty",
  );
  check((await names()).includes("jmap"), "that task in the list");
  await refused("NOT_FOUND", "pim_get_event", { event_id: created.other.id });
  const many = Array.from({ length: 101 }, (_, index) => `many-${index}`);
  const { created: more } = await jmap("CalendarEvent/set", {
    create: Object.fromEntries(
      many.map((name) => [
        name,
        {
          "@type": "Task",
          uid: `${marker}-${name}`,
          calendarIds: { [calendar_id]: true },
          title: `${marker} many`,
        },
      ]),
    ),
  });
  const all = await call("pim_list_tasks", { limit: 1 });
  check(
    all.complete && all.total > many.length,
    `more tasks than one request reads: ${all.total}`,
  );
  await jmap("CalendarEvent/set", {
    destroy: many.map((name) => more[name].id),
  });
  for (const { task_id } of [
    timed,
    dated,
    undated,
    weekly,
    { task_id: created.other.id },
  ]) {
    await call("pim_delete_task", { task_id });
    await refused("NOT_FOUND", "pim_get_task", { task_id });
  }
  for (const name of stored) await caldav(name);
  check((await names()) === "", "nothing left behind");
});

// Stalwart 0.15 adds isOrdered to a name or an address that it writes anew.
const unordered = (value: unknown): unknown =>
  JSON.parse(
    JSON.stringify(value ?? null, (key, inner) =>
      key === "isOrdered" ? undefined : inner,
    ),
  );
const sameFields = (left: Result, right: Result, fields: string[]) => {
  for (const field of fields)
    check(
      isDeepStrictEqual(unordered(left[field]), unordered(right[field])),
      `${field} stays: ${JSON.stringify(left[field])} is not ${JSON.stringify(right[field])}`,
    );
};

await step("contacts", async () => {
  const books = (await call("pim_list_address_books")).items;
  check(books.length, "an address book");
  const { contact_id } = await call("pim_create_contact", {
    address_book_id: books[0].address_book_id,
    given_name: word,
    middle_name: "King",
    surname: "Ada",
    emails: [{ value: "ada@example.test", types: ["work"], label: "Desk" }],
    phones: [{ value: "+1 555 0100", types: ["private", "mobile"] }],
    addresses: [
      { value: { street: "1 Main St", country: "USA" }, types: ["private"] },
    ],
    organization: "Example Org",
    title: "Analyst",
    note: "From the VM",
    birthday: "1990-05-06",
  });
  // Contact search matches whole name words; a hyphen would split the marker.
  await until("contact in the search index", async () => {
    const { items } = await call("pim_search_contacts", { text: word });
    return items.some((card: Result) => card.contact_id === contact_id)
      ? true
      : undefined;
  });
  const { card, ...shown } = await call("pim_get_contact", { contact_id });
  check(
    isDeepStrictEqual(
      [shown.name, shown.titles, shown.notes, shown.addresses, shown.birthday],
      [
        `${word} King Ada`,
        ["Analyst"],
        ["From the VM"],
        ["1 Main St, USA"],
        "1990-05-06",
      ],
    ),
    `details: ${JSON.stringify(shown)}`,
  );
  check(
    isDeepStrictEqual(
      [card.emails.k1, card.phones.k1],
      [
        {
          address: "ada@example.test",
          contexts: { work: true },
          label: "Desk",
        },
        {
          number: "+1 555 0100",
          contexts: { private: true },
          features: { mobile: true },
        },
      ],
    ),
    `types and labels: ${JSON.stringify(card)}`,
  );
  await call("pim_update_contact", {
    contact_id,
    emails: [{ replaces: "ada@example.test", value: "ada2@example.test" }],
    organizations: [{ replaces: "Example Org", value: null }],
    middle_name: null,
    birthday: null,
  });
  const updated = await call("pim_get_contact", { contact_id });
  check(
    updated.name === `${word} Ada` &&
      updated.emails.join() === "ada2@example.test" &&
      updated.card.emails.k1.label === "Desk" &&
      updated.organizations.length === 0 &&
      updated.birthday === null,
    `updated: ${JSON.stringify(updated)}`,
  );
  sameFields(updated.card, card, ["phones", "titles", "notes"]);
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
    notes: [{ value: "changed" }],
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

async function storeCard(name: string, lines: string[]): Promise<string> {
  await carddav(name, [...lines, `UID:${name}`]);
  const { list } = await jmap("ContactCard/get", {
    ids: null,
    properties: ["id", "uid"],
  });
  return list.find((card: Result) => card.uid === name).id;
}

await step("two changes of one contact at once", async () => {
  const contact_id = await storeCard(`${word}-twice`, [
    "VERSION:3.0",
    "FN:Ada",
    "item1.TEL:+1 555 0100",
    "item1.X-ABLabel:Boat",
    "TITLE:Analyst",
  ]);
  let [number, title] = ["+1 555 0100", "Analyst"];
  for (let round = 0; round < 6; round++) {
    const change = (field: string, replaces: string, value: string) =>
      call("pim_update_contact", {
        contact_id,
        [field]: [{ replaces, value }],
      });
    const [nextNumber, nextTitle] = [`+1 555 020${round}`, `Rank ${round}`];
    await Promise.all([
      change("phones", number, nextNumber),
      change("titles", title, nextTitle),
    ]);
    [number, title] = [nextNumber, nextTitle];
    const { card } = await call("pim_get_contact", { contact_id });
    check(
      JSON.stringify(card.phones).includes(number) &&
        JSON.stringify(card.titles).includes(title),
      `both changes stay: ${JSON.stringify([card.phones, card.titles])}`,
    );
  }
  await call("pim_delete_contact", { contact_id });
});

await step("a contact that a phone wrote", async () => {
  const photo = "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAMCAgMCAgM=";
  const store = (name: string) =>
    storeCard(name, [
      "VERSION:3.0",
      "N:Lovelace;Ada;King;Dr.;",
      "FN:Dr. Ada King Lovelace",
      "X-PHONETIC-FIRST-NAME:Eida",
      "ORG:Example Org;Engines",
      "ORG:Second Org",
      "EMAIL;type=INTERNET;type=HOME;type=pref:home@example.test",
      ...Array.from({ length: 10 }, (_, index) => [
        `item${index}.EMAIL;type=INTERNET:e${index}@example.test`,
        `item${index}.X-ABLabel:Label ${index}`,
      ]).flat(),
      "TEL;type=CELL;type=VOICE;type=pref:+1 555 0100",
      "TEL;type=HOME:+1 555 0101",
      "item20.ADR:;;2 Side St;Shelbyville;IL;12346;USA",
      "item20.X-ABLabel:Cabin",
      "BDAY;value=date:1815-12-10",
      "NOTE:First",
      "NOTE:Second",
      `PHOTO;ENCODING=b;TYPE=JPEG:${photo}`,
    ]);
  const labelsOf = (vcard: string) =>
    Object.fromEntries(
      [...vcard.matchAll(/^(item\d+)\.X-ABLabel:(.*)$/gim)].map((line) => [
        line[1],
        line[2],
      ]),
    );

  const contact_id = await store(`${word}-phone`);
  const vcard = await carddav(`${word}-phone`);
  const { card: before } = await call("pim_get_contact", { contact_id });
  await call("pim_update_contact", {
    contact_id,
    phones: [{ replaces: "+1 555 0100", value: "+1 555 0199" }],
    surname: "Byron",
    name: "Dr. Ada King Byron",
    organizations: [{ replaces: "Example Org", value: "New Org" }],
    notes: [{ replaces: "First", value: "Changed" }],
  });
  const { card: after } = await call("pim_get_contact", { contact_id });
  sameFields(after, before, ["emails", "addresses", "anniversaries", "media"]);
  check(
    isDeepStrictEqual(
      [after.phones, after.organizations, after.notes],
      [
        {
          ...before.phones,
          k1: { ...before.phones.k1, number: "+1 555 0199" },
        },
        {
          ...before.organizations,
          k1: { ...before.organizations.k1, name: "New Org" },
        },
        { ...before.notes, k1: { note: "Changed" } },
      ],
    ),
    `one entry of each field changed: ${JSON.stringify(after)}`,
  );
  const kinds = (card: Result) =>
    card.name.components.map((part: Result) => `${part.kind}=${part.value}`);
  check(
    kinds(after).join() === "surname=Byron,given=Ada,given2=King,title=Dr.",
    `the other name parts stay: ${JSON.stringify(after.name)}`,
  );
  const changed = await carddav(`${word}-phone`);
  check(
    isDeepStrictEqual(labelsOf(changed), labelsOf(vcard)) &&
      Object.keys(labelsOf(changed)).length === 11 &&
      changed.includes(photo) &&
      changed.includes("X-PHONETIC-FIRST-NAME:Eida"),
    `the phone finds its labels and photo: ${changed}`,
  );

  await call("pim_update_contact", {
    contact_id,
    emails: [
      { replaces: "e3@example.test", value: null },
      { value: "new@example.test", types: ["work"] },
    ],
  });
  const { card: fewer } = await call("pim_get_contact", { contact_id });
  const kept = Object.entries(before.emails as Result).filter(
    ([, email]) => email.address !== "e3@example.test",
  );
  check(
    kept.length === 10 &&
      isDeepStrictEqual(fewer.emails, {
        ...Object.fromEntries(kept),
        k12: { address: "new@example.test", contexts: { work: true } },
      }),
    `only that email is gone: ${JSON.stringify(fewer.emails)}`,
  );
  sameFields(fewer, after, ["addresses", "phones", "notes", "name"]);
  await refused("CONTACT_ENTRY_REFUSED", "pim_update_contact", {
    contact_id,
    emails: [{ replaces: "e3@example.test", value: "x@example.test" }],
  });
  await call("pim_update_contact", { contact_id, name: "The Countess" });
  await refused("CONTACT_NAME_REFUSED", "pim_update_contact", {
    contact_id,
    surname: "Noel",
  });
  await call("pim_delete_contact", { contact_id });

  const other = await store(`${word}-raw`);
  const raw = async (patch: Result) => {
    await jmap("ContactCard/set", { update: { [other]: patch } });
    return (await jmap("ContactCard/get", { ids: [other] })).list[0].emails;
  };
  const shifted = await raw({ "notes/k1/note": "Changed" });
  check(
    !isDeepStrictEqual(shifted, before.emails) &&
      !("Cabin" in labelsOf(await carddav(`${word}-raw`))),
    `Stalwart 0.15 mixes up labels by itself: ${JSON.stringify(shifted)}`,
  );
  await raw({ "emails/k1": null });
  const emptied = await carddav(`${word}-raw`);
  check(
    /EMAIL[^:\r\n]*:\r?$/m.test(emptied) && !/EMAIL[^:\r\n]*:\r?$/m.test(vcard),
    `Stalwart 0.15 leaves an empty line for null: ${emptied}`,
  );
  await call("pim_delete_contact", { contact_id: other });
});

await step("values that a card holds in another form", async () => {
  const name = `${word}-forms`;
  const contact_id = await storeCard(name, [
    "VERSION:3.0",
    "N:Lovelace;Ada;;;",
    "FN:Ada Lovelace",
    "ADR;TYPE=HOME:;;10 Old St;;;;",
    "ADR;TYPE=WORK:;;30 Work St;;;;",
    "LABEL;TYPE=HOME:10 Old St",
    "TEL;VALUE=uri:tel:+12025550101",
    "TEL;VALUE=uri:tel:+12025550103",
    "BDAY:1990-05-06T00:30:00+09:00",
  ]);
  const shown = await call("pim_get_contact", { contact_id });
  check(
    shown.birthday === null && shown.born_at === "1990-05-05T15:30:00Z",
    `a moment of birth: ${JSON.stringify([shown.birthday, shown.born_at])}`,
  );
  check(
    (await carddav(name)).includes("BDAY:1990-05-06T00:30:00+09:00\r\n"),
    "the card holds the offset before a change",
  );
  await refused("BIRTHDAY_REFUSED", "pim_update_contact", {
    contact_id,
    birthday: "1990-05-06",
  });
  const address = { replaces: "10 Old St", value: { street: "20 New St" } };
  await refused("CONTACT_VALUE_REPEATED", "pim_update_contact", {
    contact_id,
    addresses: [address],
  });
  await call("pim_update_contact", {
    contact_id,
    phones: [
      { replaces: "tel:+12025550101", value: "+1 202 555 0102" },
      { replaces: "tel:+12025550103", value: "tel:+12025550104" },
    ],
    addresses: [{ replaces: "30 Work St", value: { street: "40 Work St" } }],
  });
  const vcard = await carddav(name);
  check(
    /^TEL(?![^:]*VALUE)[^:]*:\+1 202 555 0102\r?$/im.test(vcard) &&
      /^TEL[^:]*VALUE=URI[^:]*:tel:\+12025550104\r?$/im.test(vcard) &&
      vcard.includes("LABEL;TYPE=HOME:10 Old St") &&
      vcard.includes("40 Work St") &&
      !vcard.includes("30 Work St"),
    `the phone finds the new values: ${vcard}`,
  );
  check(
    /^BDAY;PROP-ID=k1:1990-05-05T15:30:00Z\r?$/m.test(vcard),
    `Stalwart 0.15 drops the offset of a birthday: ${vcard}`,
  );
  await call("pim_delete_contact", { contact_id });

  const lunar = await storeCard(`${word}-lunar`, [
    "VERSION:4.0",
    "FN:Ada Lovelace",
    "BDAY;CALSCALE=CHINESE:19700506",
    "NOTE:First",
  ]);
  const born = await call("pim_get_contact", { contact_id: lunar });
  check(
    born.birthday === null &&
      isDeepStrictEqual(born.birthday_other_calendar, {
        calendar: "chinese",
        date: "1970-05-06",
      }),
    `a lunar birthday: ${JSON.stringify(born)}`,
  );
  for (const birthday of ["1970-06-09", null])
    await refused("BIRTHDAY_REFUSED", "pim_update_contact", {
      contact_id: lunar,
      birthday,
    });
  await call("pim_update_contact", {
    contact_id: lunar,
    notes: [{ replaces: "First", value: "Changed" }],
  });
  const lunarLine = /^BDAY(?=[^:]*;CALSCALE=CHINESE)[^:]*:19700506\r?$/im;
  const keptLunar = await carddav(`${word}-lunar`);
  check(
    lunarLine.test(keptLunar) && keptLunar.includes("Changed"),
    `another change keeps the lunar calendar: ${keptLunar}`,
  );
  await jmap("ContactCard/set", {
    update: { [lunar]: { "notes/k1/note": "Raw" } },
  });
  const lostLunar = await carddav(`${word}-lunar`);
  check(
    !lunarLine.test(lostLunar) && lostLunar.includes("Raw"),
    `Stalwart 0.15 drops the calendar of a date by itself: ${lostLunar}`,
  );
  await call("pim_delete_contact", { contact_id: lunar });

  const translated = await storeCard(`${word}-translated`, [
    "VERSION:4.0",
    "N;ALTID=1;LANGUAGE=en:Lovelace;Ada;;;",
    "N;ALTID=1;LANGUAGE=ko:러브레이스;에이다;;;",
    "FN;ALTID=1;LANGUAGE=en:Ada Lovelace",
    "FN;ALTID=1;LANGUAGE=ko:에이다 러브레이스",
    "ADR;ALTID=1;LANGUAGE=en:;;1 Main St;Seoul;;;",
    "ADR;ALTID=1;LANGUAGE=ko:;;1 큰길;서울;;;",
    "NOTE:First",
  ]);
  for (const change of [
    { addresses: [{ replaces: "1 Main St, Seoul", value: null }] },
    { surname: "Byron" },
  ])
    await refused("CONTACT_VALUE_REPEATED", "pim_update_contact", {
      contact_id: translated,
      ...change,
    });
  await call("pim_update_contact", {
    contact_id: translated,
    notes: [{ replaces: "First", value: "Changed" }],
  });
  const kept = await carddav(`${word}-translated`);
  check(
    ["1 큰길", "1 Main St", "에이다 러브레이스", "Changed"].every((text) =>
      kept.includes(text),
    ),
    `another change keeps the translations: ${kept}`,
  );
  await call("pim_delete_contact", { contact_id: translated });
});

await step("a value that moves to another field", async () => {
  const email = `${word}@moved.example.org`;
  const search = async (filter: Result) =>
    (await call("pim_search_contacts", filter)).items.map(
      ({ contact_id }: Result) => contact_id,
    );
  const indexed = (contact_id: string, filter: Result) =>
    until("the contact in the search index", async () =>
      (await search(filter)).includes(contact_id) ? true : undefined,
    );
  const store = async (name: string) => {
    const contact_id = await storeCard(name, [
      "VERSION:4.0",
      `FN:${name}`,
      `NOTE:${email}`,
    ]);
    await indexed(contact_id, { text: email });
    return contact_id;
  };
  const contact_id = await store(`${word}-moved`);
  await call("pim_update_contact", {
    contact_id,
    emails: [{ value: email }],
    notes: [{ replaces: email, value: null }],
  });
  const later = await store(`${word}-later`);
  check(
    !(await search({ email })).includes(contact_id),
    "Stalwart 0.15 does not index a value that moved in one call",
  );
  await call("pim_update_contact", {
    contact_id: later,
    notes: [{ replaces: email, value: null }],
  });
  await call("pim_update_contact", {
    contact_id: later,
    emails: [{ value: email }],
  });
  await indexed(later, { email });
  for (const id of [contact_id, later])
    await call("pim_delete_contact", { contact_id: id });
});

const person = async (name: string, address_book_id: string) =>
  (
    await call("pim_create_contact", {
      address_book_id,
      given_name: word,
      surname: name,
    })
  ).contact_id;

await step("contact groups", async () => {
  const [{ address_book_id }] = (await call("pim_list_address_books")).items;
  const ada = await person("Ada", address_book_id);
  const bob = await person("Bob", address_book_id);
  const { group_id } = await call("pim_create_contact_group", {
    address_book_id,
    name: `${marker} team`,
    contact_ids: [ada],
  });
  const members = async () =>
    (await call("pim_get_contact", { contact_id: group_id })).members;
  const add = { group_id, contact_ids: [ada, bob] };
  check(
    (await call("pim_add_contacts_to_group", add)).added.join() === bob &&
      (await call("pim_add_contacts_to_group", add)).added.length === 0,
    "only the new member is added, once",
  );
  await until("members in the search index", async () =>
    (await members()).every((one: Result) => one.contact_ids.length)
      ? true
      : undefined,
  );
  const both = await members();
  check(
    both
      .flatMap((one: Result) => one.contact_ids)
      .sort()
      .join() === [ada, bob].sort().join() &&
      both.some((one: Result) => one.names.join() === `${word} Bob`),
    `the members: ${JSON.stringify(both)}`,
  );
  await until("the group in the search index", async () => {
    const { items } = await call("pim_search_contacts", { kind: "group" });
    check(
      items.every((item: Result) => item.kind === "group"),
      "only groups",
    );
    return items.some((item: Result) => item.contact_id === group_id)
      ? true
      : undefined;
  });

  await call("pim_delete_contact", { contact_id: ada });
  await until("a member without a contact", async () =>
    (await members()).some((one: Result) => one.contact_ids.length === 0)
      ? true
      : undefined,
  );
  for (const { uid } of both)
    check(
      (
        await call("pim_remove_contacts_from_group", {
          group_id,
          member_uids: [uid],
        })
      ).removed.join() === uid,
      "the member is removed",
    );
  check((await members()).length === 0, "an empty group");
  await call("pim_add_contacts_to_group", { group_id, contact_ids: [bob] });
  check((await members()).length === 1, "an empty group takes a member");
  await refused("NOT_A_GROUP", "pim_add_contacts_to_group", {
    group_id: bob,
    contact_ids: [bob],
  });
  await refused("NOT_FOUND", "pim_add_contacts_to_group", {
    group_id,
    contact_ids: [ada],
  });
  for (const contact_id of [group_id, bob])
    await call("pim_delete_contact", { contact_id });
});

await step("moving a contact", async () => {
  const [book] = (await call("pim_list_address_books")).items;
  const { created } = await jmap("AddressBook/set", {
    create: { new: { name: `${marker} second` } },
  });
  const from_address_book_id = book.address_book_id;
  const to_address_book_id = created.new.id;
  const contact_id = await person("Ada", from_address_book_id);
  const move = { contact_id, from_address_book_id, to_address_book_id };
  await refused("NOT_FOUND", "pim_move_contact", {
    ...move,
    to_address_book_id: "zzz",
  });
  const { card: before } = await call("pim_get_contact", { contact_id });
  check(
    (await call("pim_move_contact", move)).address_book_ids.join() ===
      to_address_book_id,
    "moved",
  );
  const { card: moved } = await call("pim_get_contact", { contact_id });
  check(
    Object.keys(moved.addressBookIds).join() === to_address_book_id,
    "in the other address book only",
  );
  sameFields(moved, before, ["uid", "name", "kind"]);
  await refused("NOT_IN_ADDRESS_BOOK", "pim_move_contact", move);

  await call("pim_delete_contact", { contact_id });
  const { destroyed } = await jmap("AddressBook/set", {
    destroy: [to_address_book_id],
  });
  check(destroyed?.length === 1, "the second address book is empty and gone");
});

await step("one contact in two address books", async () => {
  const [{ address_book_id: first }] = (await call("pim_list_address_books"))
    .items;
  const { created } = await jmap("AddressBook/set", {
    create: { new: { name: `${marker} copies` } },
  });
  const second = created.new.id;
  const count = 110;
  const store = async (book: string, name: string) => {
    const people = Array.from({ length: count }, (_, index) => [
      `p${index}`,
      {
        "@type": "Card",
        version: "1.0",
        uid: `${marker}-${index}`,
        name: { full: `${name} ${index}` },
        addressBookIds: { [book]: true },
      },
    ]);
    const answer = await jmap("ContactCard/set", {
      create: Object.fromEntries(people),
    });
    return people.map(([key]) => answer.created[key as string].id as string);
  };
  const originals = await store(first, "Home");
  const copies = await store(second, "Work");
  for (const index of [0, count - 1])
    await refused("CONTACT_UID_TAKEN", "pim_move_contact", {
      contact_id: originals[index],
      from_address_book_id: first,
      to_address_book_id: second,
    });

  const { group_id } = await call("pim_create_contact_group", {
    address_book_id: first,
    name: `${marker} copies`,
    contact_ids: originals.slice(0, 100),
  });
  const members = await until("the copies in the search index", async () => {
    const group = await call("pim_get_contact", { contact_id: group_id });
    return group.members.every((one: Result) => one.contact_ids.length === 2)
      ? (group.members as Result[])
      : undefined;
  });
  check(
    members.length === 100 &&
      members.every(({ uid, contact_ids, names }) => {
        const index = Number(uid.slice(marker.length + 1));
        return (
          isDeepStrictEqual(
            contact_ids.toSorted(),
            [originals[index], copies[index]].toSorted(),
          ) &&
          isDeepStrictEqual(names.toSorted(), [
            `Home ${index}`,
            `Work ${index}`,
          ])
        );
      }),
    `every copy of every member: ${JSON.stringify(members)}`,
  );
  const made = [group_id, ...originals, ...copies];
  const gone = await jmap("ContactCard/set", { destroy: made });
  check(gone.destroyed.length === made.length, "the copies are gone");
  await jmap("AddressBook/set", { destroy: [second] });
});

await step("a new address book and its new name", async () => {
  const home = `/dav/card/${encodeURIComponent(user)}/`;
  const books = async () => (await call("pim_list_address_books")).items;
  const listed = async (address_book_id: string) =>
    (await books()).find(
      (item: Result) => item.address_book_id === address_book_id,
    );
  const names = [`${marker} new`, `${marker} 새 이름`] as const;
  const [only, ...more] = await books();
  check(only.is_default && !more.length, "one address book, the default");
  const { address_book_id } = await call("pim_create_address_book", {
    name: names[0],
  });
  check((await listed(address_book_id))?.name === names[0], "listed");
  check(
    (await books()).every((item: Result) => !item.is_default),
    "Stalwart 0.15 names no default beside a second address book",
  );
  const contact_id = await person("Kept", address_book_id);
  const before = (await davList(home)).find((one) => one.name === names[0]);
  check(before, "a CardDAV client sees the new address book");
  const entries = async () =>
    (await davList(before.href))
      .map((one) => one.href)
      .filter((href) => href !== before.href);
  const [entry, ...others] = await entries();
  check(entry && !others.length, "a CardDAV client sees the contact");

  await call("pim_update_address_book", { address_book_id, name: names[1] });
  check((await listed(address_book_id))?.name === names[1], "renamed");
  check(
    (await davList(home)).find((one) => one.href === before.href)?.name ===
      names[1],
    "a CardDAV client sees the new name at the same address",
  );
  check((await entries()).join() === entry, "the contact stays for CardDAV");
  const kept = await call("pim_get_contact", { contact_id });
  check(
    kept.name === `${word} Kept` &&
      kept.address_book_ids.join() === address_book_id,
    "the contact stays",
  );
  await refused("NOT_FOUND", "pim_update_address_book", {
    address_book_id: `a${address_book_id}`,
    name: "x",
  });
  await call("pim_delete_contact", { contact_id });
  const { destroyed } = await jmap("AddressBook/set", {
    destroy: [address_book_id],
  });
  check(destroyed?.length === 1, "the address book is empty and gone");
});

await step("the ID of an occurrence elsewhere", async () => {
  /** The ID of the first occurrence of the event that has the number of `id`. */
  const occurrence = (id: string) => `e${id.padStart(6, "a")}`;
  const add = async (type: string) => {
    const create = { new: { name: `${marker} named` } };
    return (await jmap(`${type}/set`, { create })).created.new.id as string;
  };
  const calendar_id = await add("Calendar");
  const other = await add("AddressBook");
  const [{ address_book_id }] = (
    await call("pim_list_address_books")
  ).items.filter((item: Result) => item.address_book_id !== other);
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
    time_zone: "Asia/Seoul",
  };
  const [found] = (await call("pim_search_events", range)).items;
  check(
    found.base_event_id === event_id && found.event_id === occurrence(event_id),
    `the form of an occurrence ID: ${JSON.stringify(found)}`,
  );
  const wrong = occurrence(calendar_id);
  const { task_id } = await call("pim_create_task", {
    calendar_id,
    title: `${marker} named`,
  });
  const { list } = await jmap("Calendar/get", { ids: [wrong] });
  check(
    list[0]?.id === wrong && list[0].name === `${marker} named`,
    "Stalwart 0.15 answers with a calendar for the ID of an occurrence",
  );

  const { contact_id } = await call("pim_create_contact", {
    address_book_id,
    name: `${marker} named`,
  });
  const { group_id } = await call("pim_create_contact_group", {
    address_book_id,
    name: `${marker} named`,
    contact_ids: [contact_id],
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
    ["pim_update_calendar", { calendar_id: wrong, name }],
    ["pim_create_event", { calendar_id: wrong, ...event }],
    ["pim_update_event", { calendar_id: wrong, event_id }],
    ["pim_search_events", { calendar_id: wrong, ...range }],
    ["pim_create_task", { calendar_id: wrong, title: name }],
    ["pim_update_task", { calendar_id: wrong, task_id }],
    ["pim_list_tasks", { calendar_id: wrong }],
    ["pim_update_address_book", { address_book_id: book, name }],
    ["pim_create_contact", { address_book_id: book, name }],
    ["pim_search_contacts", { address_book_id: book }],
    ["pim_create_contact_group", { address_book_id: book, name }],
    [
      "pim_create_contact_group",
      { contact_ids: [contact], address_book_id, name },
    ],
    ["pim_get_contact", { contact_id: contact }],
    ["pim_update_contact", { contact_id: contact, notes: [{ value: name }] }],
    [
      "pim_move_contact",
      {
        to_address_book_id: occurrence(other),
        from_address_book_id: address_book_id,
        contact_id,
      },
    ],
    [
      "pim_move_contact",
      {
        contact_id: contact,
        from_address_book_id: address_book_id,
        to_address_book_id: other,
      },
    ],
    [
      "pim_add_contacts_to_group",
      { group_id: occurrence(group_id), contact_ids: [contact_id] },
    ],
    ["pim_add_contacts_to_group", { contact_ids: [contact], group_id }],
    [
      "pim_remove_contacts_from_group",
      { group_id: occurrence(group_id), member_uids: ["x"] },
    ],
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
  await call("pim_delete_task", { task_id });
  await call("pim_delete_sieve_script", { script_id });
  for (const one of [group_id, contact_id])
    await call("pim_delete_contact", { contact_id: one });
  await jmap("Calendar/set", { destroy: [calendar_id] });
  await jmap("AddressBook/set", { destroy: [other] });
});

await step("collections that another person shares", async () => {
  if (!friendUser) return;
  const theirs = basic(friendUser, process.env.PIM_VM_FRIEND_PASS!);
  for (const [type, kind, rights] of [
    ["Calendar", "calendar", { mayReadItems: true, mayWriteAll: true }],
    ["AddressBook", "address_book", { mayRead: true, mayWrite: true }],
  ] as const) {
    const own = await jmap(`${type}/get`, { ids: null, properties: ["id"] });
    // IDs count up in each account, so one of several is not an own ID too.
    const names = [1, 2, 3, 4, 5, 6].map((n) => `${marker} shared ${n}`);
    const shareWith = { [own.accountId]: rights };
    const { accountId, created } = await jmap(
      `${type}/set`,
      {
        create: Object.fromEntries(
          names.map((name) => [name, { name, shareWith }]),
        ),
      },
      theirs,
    );
    check(created, `${type} shared`);
    const taken = own.list.map((one: Result) => one.id);
    const [name, shared] = Object.entries<Result>(created).find(
      ([, { id }]) => !taken.includes(id),
    )!;
    const { updated } = await jmap(`${type}/set`, {
      accountId,
      update: { [shared.id]: { sortOrder: 7 } },
    });
    check(updated, "the share lets the account change it");

    const { items } = await call(`pim_list_${kind}s`);
    check(
      items.every((item: Result) => !item.name.includes("shared")),
      "not listed",
    );
    await refused("NOT_FOUND", `pim_update_${kind}`, {
      [`${kind}_id`]: shared.id,
      name: "taken",
    });
    for (const as of [authorization, theirs]) {
      const { list } = await jmap(
        `${type}/get`,
        { accountId, ids: [shared.id], properties: ["name"] },
        as,
      );
      check(list[0].name === name, "the shared one keeps its name");
    }
    const { destroyed } = await jmap(
      `${type}/set`,
      { destroy: names.map((one) => created[one].id) },
      theirs,
    );
    check(destroyed?.length === names.length, "shared ones removed");
  }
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
