// Drives a running pim-mcp over HTTP against a real Stalwart: in the NixOS
// VM test, and on the live server's test account (tests/live/run.ts).
// It exercises every tool, read and write, removes what it made, and
// prints step names and codes only.
import { setTimeout as sleep } from "node:timers/promises";
import { readFileSync } from "node:fs";

const url = new URL(process.env.PIM_VM_URL ?? "http://127.0.0.1:8766/mcp");
const token = readFileSync(process.env.PIM_VM_TOKEN_FILE!, "utf8").trim();
const self = process.env.PIM_VM_ADDRESS!;
const friend = process.env.PIM_VM_FRIEND!;

type Result = Record<string, any>;
class ToolError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.code = code;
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
  if (result.isError) throw new ToolError(JSON.parse(text).code ?? text);
  return result.structuredContent as Result;
}
async function refused(
  code: string,
  name: string,
  args: Record<string, unknown>,
) {
  try {
    await call(name, args);
  } catch (error) {
    if (error instanceof ToolError && error.code === code) return;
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

const marker = `pim-vm-${crypto.randomUUID().slice(0, 8)}`;
const word = marker.replaceAll("-", "");
const roles: Record<string, string> = {};

await step("tools listed", async () => {
  const { tools } = await rpc("tools/list", {});
  check(tools.length === 39, "every tool allowed");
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
