import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Args, Call } from "../jmap/client.ts";
import { tool, type ToolContext } from "./define.ts";
import { findEmails, foundEmails, foundIds, requireShortId } from "./ids.ts";
import { tagId, tagPrefix } from "./mail.ts";
import { entry, expect, id, stateList, trueKeys } from "./schema.ts";
import { created, inReadState, outcome, single } from "./set.ts";

const emailIds = z
  .array(id)
  .min(1)
  .max(100)
  .refine((ids) => new Set(ids).size === ids.length, "IDs must be unique");
const tags = z.array(tagId).min(1).max(20).optional();

const mailboxRoles = z.object({
  list: z.array(
    z.object({ id: z.string(), role: z.string().nullable().optional() }),
  ),
});

export function requireRole(byRole: Map<string, string>, role: string) {
  const found = byRole.get(role);
  if (!found) throw new SafeError("UPSTREAM_CHANGED");
  return found;
}

const tagPointer = (tag: string) =>
  `keywords/${tagPrefix}${tag.replaceAll("/", "~1")}`;

const patchAll = (ids: string[], patch: Record<string, unknown>) =>
  Object.fromEntries(ids.map((emailId) => [emailId, patch]));

export const setEmailFlags = tool({
  name: "pim_set_email_flags",
  effect: "change",
  description:
    "Mark up to 100 emails read or unread (seen), flagged or not (flagged), and add or remove Bulwark tags by tag ID. Only the given fields change. Returns the email IDs the server confirmed and any it refused.",
  input: {
    email_ids: emailIds,
    seen: z.boolean().optional(),
    flagged: z.boolean().optional(),
    add_tags: tags,
    remove_tags: tags,
  },
  check: (input) =>
    input.seen === undefined &&
    input.flagged === undefined &&
    !input.add_tags &&
    !input.remove_tags
      ? "Give seen, flagged, add_tags or remove_tags"
      : undefined,
  idempotent: true,
  async run(input, context) {
    const patch: Record<string, true | null> = {};
    if (input.seen !== undefined) patch["keywords/$seen"] = input.seen || null;
    if (input.flagged !== undefined)
      patch["keywords/$flagged"] = input.flagged || null;
    for (const tag of input.add_tags ?? []) patch[tagPointer(tag)] = true;
    for (const tag of input.remove_tags ?? []) patch[tagPointer(tag)] = null;
    const { emails } = await readTargets(input.email_ids, context);
    return patchEmails("updated", emails, patch, context);
  },
});

type Targets = ReturnType<typeof foundEmails>;

/** The emails that exist, and the answers to `calls` from the same request. */
async function readTargets(
  ids: string[],
  { jmap, signal }: ToolContext,
  calls: Call[] = [],
) {
  const [emails, ...answers] = await jmap.call(
    ["mail"],
    [findEmails(ids), ...calls],
    signal,
  );
  return { answers, emails: foundEmails(emails, ids) };
}

export const findRoles = (roles: string[]) =>
  roles.map((role): Call => ["Mailbox/query", { filter: { role } }]);

/** The ID of the mailbox that has each of the roles, from the answers to `findRoles`. */
export function foundRoles(roles: string[], answers: Args[]) {
  const byRole = new Map<string, string>();
  roles.forEach((role, index) => {
    const [box] = expect(foundIds, answers[index]).ids;
    if (box) byRole.set(role, box);
  });
  return byRole;
}

/** Like `readTargets`, with the ID of the mailbox that has each of the roles. */
async function readRoles(
  ids: string[],
  roles: ("inbox" | "trash" | "junk")[],
  context: ToolContext,
  calls: Call[] = [],
) {
  const { emails, answers } = await readTargets(ids, context, [
    ...findRoles(roles),
    ...calls,
  ]);
  const byRole = foundRoles(roles, answers.splice(0, roles.length));
  return { emails, byRole, answers };
}

/** Like `readTargets`, with the one mailbox that a tool names. */
async function readFiling(
  input: { email_ids: string[]; mailbox_id: string },
  context: ToolContext,
) {
  requireShortId(input.mailbox_id);
  const { answers, emails } = await readTargets(input.email_ids, context, [
    ["Mailbox/get", { ids: [input.mailbox_id], properties: ["role"] }],
  ]);
  const box = entry(expect(mailboxRoles, answers[0]).list, input.mailbox_id);
  if (!box) throw new SafeError("NOT_FOUND");
  return { emails, role: box.role };
}

async function patchEmails(
  name: "moved" | "updated" | "reported" | "trashed",
  { found, failed }: Targets,
  patch: Record<string, unknown>,
  { jmap, signal, attempt }: ToolContext,
) {
  const [result] = await jmap.call(
    ["mail"],
    [["Email/set", { update: patchAll(found, patch) }]],
    signal,
    { attempt },
  );
  const written = outcome(result, "updated", found);
  return { [name]: written.done, failed: [...written.failed, ...failed] };
}

export const moveEmails = tool({
  name: "pim_move_emails",
  effect: "change",
  description:
    "Move up to 100 emails into one mailbox, taking them out of every other mailbox. The server deletes mail in Trash or Junk for good after a while, 30 days by default. Moving an email into Junk teaches the spam filter that it is spam, and moving it out of Junk to anywhere but Trash teaches that it is not. Use pim_report_spam and pim_report_not_spam for that, because this tool leaves the spam mark that other mail clients read as it is. The server keeps a copy of an email that taught the filter for 180 days by default, even when the email is deleted for good before that. To file an email in an extra mailbox while keeping it where it is, use pim_add_emails_to_mailbox.",
  input: { email_ids: emailIds, mailbox_id: id },
  idempotent: true,
  async run(input, context) {
    const { emails } = await readFiling(input, context);
    return patchEmails(
      "moved",
      emails,
      { mailboxIds: { [input.mailbox_id]: true } },
      context,
    );
  },
});

export const addEmailsToMailbox = tool({
  name: "pim_add_emails_to_mailbox",
  effect: "change",
  description:
    "Also file up to 100 emails in a mailbox, keeping their other mailboxes (one email can be in several, like labels). Trash and Junk are refused (TRASH_REFUSED), because the server deletes an email in one of them for good after a while, wherever else it is. This does not rescue an email that is in Trash or Junk: take it out with pim_move_emails.",
  input: { email_ids: emailIds, mailbox_id: id },
  idempotent: true,
  async run(input, context) {
    const { emails, role } = await readFiling(input, context);
    if (role === "trash" || role === "junk")
      throw new SafeError("TRASH_REFUSED");
    return patchEmails(
      "updated",
      emails,
      { [`mailboxIds/${input.mailbox_id}`]: true },
      context,
    );
  },
});

export const removeEmailsFromMailbox = tool({
  name: "pim_remove_emails_from_mailbox",
  effect: "change",
  description:
    "Take up to 100 emails out of one mailbox while they stay in their others. The server refuses for an email that would be left in no mailbox; use pim_move_emails or pim_trash_emails for that. Taking an email out of Junk teaches the spam filter that it is not spam, unless the email is in Trash too. To train the filter, the server keeps a copy of the email for 180 days by default, even when the email is deleted for good before that.",
  input: { email_ids: emailIds, mailbox_id: id },
  idempotent: true,
  async run(input, context) {
    const { emails } = await readFiling(input, context);
    return patchEmails(
      "updated",
      emails,
      { [`mailboxIds/${input.mailbox_id}`]: null },
      context,
    );
  },
});

const mailboxName = z.string().min(1).max(255);

export const createMailbox = tool({
  name: "pim_create_mailbox",
  effect: "change",
  description:
    "Create a mailbox (folder), optionally inside parent_id. Not idempotent: on WRITE_OUTCOME_UNKNOWN, list mailboxes before retrying.",
  input: { name: mailboxName, parent_id: id.optional() },
  async run(input, { jmap, signal, attempt }) {
    if (input.parent_id) requireShortId(input.parent_id);
    const [result] = await jmap.call(
      ["mail"],
      [
        [
          "Mailbox/set",
          {
            create: {
              new: { name: input.name, parentId: input.parent_id ?? null },
            },
          },
        ],
      ],
      signal,
      { attempt },
    );
    return {
      mailbox_id: created(result, "new"),
      name: input.name,
      parent_id: input.parent_id ?? null,
    };
  },
});

export const updateMailbox = tool({
  name: "pim_update_mailbox",
  effect: "change",
  description:
    "Rename a mailbox and/or move it under another parent (parent_id null moves it to the top level).",
  input: {
    mailbox_id: id,
    name: mailboxName.optional(),
    parent_id: id.nullable().optional(),
  },
  check: (input) =>
    input.name === undefined && input.parent_id === undefined
      ? "Give name or parent_id"
      : undefined,
  idempotent: true,
  async run(input, { jmap, signal, attempt }) {
    requireShortId(input.mailbox_id);
    if (input.parent_id) requireShortId(input.parent_id);
    const patch: Record<string, unknown> = {};
    if (input.name !== undefined) patch.name = input.name;
    if (input.parent_id !== undefined) patch.parentId = input.parent_id;
    const [result] = await jmap.call(
      ["mail"],
      [["Mailbox/set", { update: { [input.mailbox_id]: patch } }]],
      signal,
      {
        attempt,
      },
    );
    single(result, "updated", input.mailbox_id);
    return { ...input };
  },
});

export const deleteMailbox = tool({
  name: "pim_delete_mailbox",
  effect: "destroy",
  description:
    "Delete an empty mailbox with no child mailboxes. A mailbox that still holds emails is refused with MAILBOX_NOT_EMPTY; emails are never deleted along with it.",
  input: { mailbox_id: id },
  async run(input, { jmap, signal, attempt }) {
    requireShortId(input.mailbox_id);
    const [result] = await jmap.call(
      ["mail"],
      [
        [
          "Mailbox/set",
          { destroy: [input.mailbox_id], onDestroyRemoveEmails: false },
        ],
      ],
      signal,
      { attempt },
    );
    single(result, "destroyed", input.mailbox_id);
    return { deleted: input.mailbox_id };
  },
});

export const reportSpam = tool({
  name: "pim_report_spam",
  effect: "change",
  description:
    "Report up to 100 emails as spam: move them to Junk, out of every other mailbox, mark them as spam for other mail clients, and teach the server's spam filter. The filter learns in its next training, not at once, and it can miss a report that follows a training on the same day. To train the filter, the server keeps a copy of the email for 180 days by default, even when the email is deleted for good before that. An email that is already in Junk and marked, such as one that the filter put there, teaches nothing new. The server deletes mail in Junk for good after a while, 30 days by default. To take a report back, use pim_report_not_spam.",
  input: { email_ids: emailIds },
  idempotent: true,
  async run(input, context) {
    const { emails, byRole } = await readRoles(
      input.email_ids,
      ["junk"],
      context,
    );
    const junk = requireRole(byRole, "junk");
    return patchEmails(
      "reported",
      emails,
      {
        mailboxIds: { [junk]: true },
        "keywords/$junk": true,
        "keywords/$notjunk": null,
      },
      context,
    );
  },
});

export const reportNotSpam = tool({
  name: "pim_report_not_spam",
  effect: "change",
  description:
    "Report up to 100 emails as not spam, or take back pim_report_spam: move them out of Junk and Trash into the Inbox, mark them as not spam for other mail clients, and teach the server's spam filter. The filter learns in its next training, not at once, and it can miss a report that follows a training on the same day. To train the filter, the server keeps a copy of the email for 180 days by default, even when the email is deleted for good before that. The server does not remember where an email was before a report, so it goes to the Inbox. It also stays in the mailboxes besides Junk and Trash that it is in now.",
  input: { email_ids: emailIds },
  idempotent: true,
  async run(input, context) {
    const { emails, byRole } = await readRoles(
      input.email_ids,
      ["inbox", "trash", "junk"],
      context,
    );
    return patchEmails(
      "reported",
      emails,
      {
        [`mailboxIds/${requireRole(byRole, "junk")}`]: null,
        [`mailboxIds/${requireRole(byRole, "trash")}`]: null,
        [`mailboxIds/${requireRole(byRole, "inbox")}`]: true,
        "keywords/$junk": null,
        "keywords/$notjunk": true,
      },
      context,
    );
  },
});

export const trashEmails = tool({
  name: "pim_trash_emails",
  effect: "change",
  description:
    "Move up to 100 emails to the Trash mailbox, out of all others. They can be moved back until the server deletes them for good, after 30 days by default. This teaches the spam filter nothing, also for an email that was in Junk. Use pim_report_spam for spam.",
  input: { email_ids: emailIds },
  idempotent: true,
  async run(input, context) {
    const { emails, byRole } = await readRoles(
      input.email_ids,
      ["trash"],
      context,
    );
    const trash = requireRole(byRole, "trash");
    return patchEmails(
      "trashed",
      emails,
      { mailboxIds: { [trash]: true } },
      context,
    );
  },
});

const placed = z.object({
  mailboxIds: z.record(z.string(), z.boolean()),
});

export const destroyEmails = tool({
  name: "pim_destroy_emails",
  effect: "destroy",
  description:
    "Permanently delete up to 100 emails. Only emails that are solely in Trash or Junk are accepted; any other email refuses the whole request with NOT_IN_TRASH before anything is deleted. Cannot be undone. The server still keeps a copy of an email that taught the spam filter, for 180 days after the last lesson by default.",
  input: { email_ids: emailIds },
  idempotent: true,
  run: (input, context) =>
    inReadState(context.attempt, async () => {
      const { emails, byRole, answers } = await readRoles(
        input.email_ids,
        ["trash", "junk"],
        context,
        [["Email/get", { ids: input.email_ids, properties: ["mailboxIds"] }]],
      );
      const disposable = new Set(byRole.values());
      const { state, list } = expect(stateList, answers[0]);
      for (const emailId of emails.found) {
        const email = entry(list, emailId);
        if (!email) throw new SafeError("STATE_CHANGED");
        const boxes = trueKeys(expect(placed, email).mailboxIds);
        if (!boxes.length || boxes.some((box) => !disposable.has(box)))
          throw new SafeError("NOT_IN_TRASH");
      }
      const [result] = await context.jmap.call(
        ["mail"],
        [["Email/set", { ifInState: state, destroy: emails.found }]],
        context.signal,
        { attempt: context.attempt },
      );
      const { done, failed } = outcome(result, "destroyed", emails.found);
      return { destroyed: done, failed: [...failed, ...emails.failed] };
    }),
});
