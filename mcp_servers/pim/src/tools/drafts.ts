import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import {
  SafeError,
  safeError,
  stoppedWrite,
  type Step,
  type WriteDetails,
} from "../errors.ts";
import { argsOf, type Call, type Jmap } from "../jmap/client.ts";
import { tool, type ToolContext } from "./define.ts";
import { findEmails, foundEmails } from "./ids.ts";
import { requireRole } from "./mail-write.ts";
import {
  deliveriesOf,
  nobodyAccepted,
  recipientsOf,
  reported,
  type Deliveries,
  type Recipient,
} from "./recipients.ts";
import { entry, expect, id, stateList } from "./schema.ts";
import { created, inReadState, newState, single } from "./set.ts";

const recipient = z.object({
  email: z.email().max(320),
  name: z.string().max(200).optional(),
});
const recipients = z.array(recipient).max(50);
const compose = {
  to: recipients.min(1),
  cc: recipients.optional(),
  bcc: recipients.optional(),
  subject: z.string().max(998).optional(),
  text_body: z.string().max(1_000_000),
  identity_id: id.optional(),
  reply_to_email_id: id.optional(),
};
type Compose = z.infer<z.ZodObject<typeof compose>>;
// A reply takes its subject from the original; anything else needs one.
const subjectRule = (input: Compose) =>
  input.subject === undefined && input.reply_to_email_id === undefined
    ? "Give subject or reply_to_email_id"
    : undefined;

const mailboxes = z.object({
  list: z.array(
    z.object({ id: z.string(), role: z.string().nullable().optional() }),
  ),
});
const identities = z.object({
  list: z.array(
    z.object({ id: z.string(), name: z.string(), email: z.string() }),
  ),
});
const addressList = z
  .array(
    z.object({
      name: z.string().nullable().optional(),
      email: z.string().nullable(),
    }),
  )
  .nullable()
  .optional();
const stored = z.object({
  id: z.string(),
  subject: z.string().nullable().optional(),
  messageId: z.array(z.string()).nullable().optional(),
  inReplyTo: z.array(z.string()).nullable().optional(),
  references: z.array(z.string()).nullable().optional(),
  mailboxIds: z.record(z.string(), z.boolean()).optional(),
  keywords: z.record(z.string(), z.boolean()).optional(),
  from: addressList,
  to: addressList,
  cc: addressList,
  bcc: addressList,
});
type Stored = z.infer<typeof stored>;

const bodyPart = z.object({
  type: z.string().nullable(),
  name: z.string().nullable(),
  disposition: z.string().nullable(),
});
const groups = z.array(z.object({ name: z.string().nullable() })).nullish();
const draftContent = z.object({
  headers: z.array(z.object({ name: z.string() })),
  bodyStructure: bodyPart,
  "header:Cc:asGroupedAddresses": groups,
  "header:Bcc:asGroupedAddresses": groups,
});
const replaceableHeaders = new Set([
  "from",
  "to",
  "cc",
  "bcc",
  "subject",
  "in-reply-to",
  "references",
  // Every client writes these, and Stalwart writes them anew.
  "message-id",
  "date",
  "mime-version",
  "content-type",
  "content-transfer-encoding",
  // These name the client and, in Bulwark, whether the old text ends with the signature.
  "user-agent",
  "x-bulwark-signature",
]);
const isReplaceable = (headers: { name: string }[]) => {
  const names = headers.map(({ name }) => name.toLowerCase());
  return (
    names.every((name) => replaceableHeaders.has(name)) &&
    new Set(names).size === names.length
  );
};
// Stalwart marks an attached text without a name in no way, so only a single part is safe.
const isPlainText = (part: z.infer<typeof bodyPart>) =>
  part.type === "text/plain" &&
  part.name === null &&
  part.disposition !== "attachment";

/** Everything a draft or send needs to know before writing, in one read. */
async function prepare(
  jmap: Jmap,
  signal: AbortSignal,
  emailIds: string[],
  moreProperties: string[] = [],
) {
  const reads: Call[] = emailIds.length
    ? [
        findEmails(emailIds),
        [
          "Email/get",
          {
            ids: emailIds,
            properties: [
              "subject",
              "messageId",
              "inReplyTo",
              "references",
              "mailboxIds",
              "keywords",
              "from",
              "to",
              "cc",
              "bcc",
              ...moreProperties,
            ],
          },
        ],
      ]
    : [];
  const [boxes, who, real, emails] = await jmap.call(
    ["mail", "submission"],
    [
      ["Mailbox/get", { ids: null, properties: ["role"] }],
      ["Identity/get", { ids: null }],
      ...reads,
    ],
    signal,
  );
  const roles = new Map<string, string>();
  for (const box of expect(mailboxes, boxes).list)
    if (box.role) roles.set(box.role, box.id);
  if (real && foundEmails(real, emailIds).failed.length)
    throw new SafeError("NOT_FOUND");
  const { state, list } = emails
    ? expect(stateList, emails)
    : { state: "", list: [] };
  const found = (emailId: string) => {
    const email = entry(list, emailId);
    if (!email) throw new SafeError("NOT_FOUND");
    return email;
  };
  return {
    state,
    drafts: requireRole(roles, "drafts"),
    sent: requireRole(roles, "sent"),
    identities: expect(identities, who).list,
    email: (emailId: string) => expect(stored, found(emailId)),
    headers: (emailId: string) =>
      expect(draftContent.pick({ headers: true }), found(emailId)).headers,
    content: (emailId: string) => expect(draftContent, found(emailId)),
  };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;

function identityFor({ identities }: Prepared, wanted: string | undefined) {
  const found = wanted
    ? identities.find((identity) => identity.id === wanted)
    : identities[0];
  if (!found) throw new SafeError(wanted ? "NOT_FOUND" : "UPSTREAM_CHANGED");
  return found;
}

/** The identity that a stored draft names in From. The server sends under the address of an identity, whatever From says. */
function identityOf({ identities }: Prepared, { from }: Stored) {
  const sender = reported(from?.[0]?.email ?? "");
  const found = identities.find(({ email }) => reported(email) === sender);
  if (!found) throw new SafeError("IDENTITY_REQUIRED");
  return found;
}

/** A draft in the Drafts mailbox, or NOT_A_DRAFT. */
function requireDraft(prepared: Prepared, emailId: string) {
  const email = prepared.email(emailId);
  if (!email.keywords?.$draft || !email.mailboxIds?.[prepared.drafts])
    throw new SafeError("NOT_A_DRAFT");
  return email;
}

function requirePlainDraft(prepared: Prepared, emailId: string) {
  const email = requireDraft(prepared, emailId);
  const content = prepared.content(emailId);
  // Stalwart shows only the last of several Cc headers, and an address without its group.
  const groups = [
    ...(content["header:Cc:asGroupedAddresses"] ?? []),
    ...(content["header:Bcc:asGroupedAddresses"] ?? []),
  ];
  if (
    !isPlainText(content.bodyStructure) ||
    !isReplaceable(content.headers) ||
    groups.some(({ name }) => name !== null)
  )
    throw new SafeError("DRAFT_CONTENT_REFUSED");
  return email;
}

function draftBody(prepared: Prepared, input: Compose, old?: Stored) {
  const identity = identityFor(prepared, input.identity_id);
  const original = input.reply_to_email_id
    ? prepared.email(input.reply_to_email_id)
    : undefined;
  const parent = original?.messageId?.[0];
  const subject =
    input.subject ??
    (/^re:/i.test(original?.subject ?? "")
      ? original!.subject!
      : `Re: ${original?.subject ?? ""}`.trimEnd());
  const people = (list: z.infer<typeof addressList>) =>
    (list ?? []).map((person) => ({
      name: person.name ?? null,
      email: person.email,
    }));
  const oldSender = input.identity_id ? undefined : old?.from;
  return {
    identity,
    email: {
      mailboxIds: old?.mailboxIds ?? { [prepared.drafts]: true },
      keywords: old?.keywords ?? { $draft: true, $seen: true },
      from: people(oldSender?.length ? oldSender : [identity]),
      to: people(input.to),
      cc: people(input.cc ?? old?.cc),
      bcc: people(input.bcc ?? old?.bcc),
      subject,
      ...(parent
        ? {
            inReplyTo: [parent],
            references: [...(original?.references ?? []), parent],
          }
        : old && !original
          ? { inReplyTo: old.inReplyTo, references: old.references }
          : {}),
      textBody: [{ partId: "body", type: "text/plain" }],
      bodyValues: { body: { value: input.text_body } },
    },
  };
}

const replyNote =
  "With reply_to_email_id the draft threads under that email and takes 'Re: <subject>' unless subject is given.";

export const createDraft = tool({
  name: "pim_create_draft",
  effect: "change",
  description: `Save a new plain-text draft in the Drafts mailbox; nothing is sent. From is the identity (identity_id, default the first from pim_list_identities). ${replyNote} Not idempotent: on WRITE_OUTCOME_UNKNOWN, search Drafts before retrying.`,
  input: compose,
  check: subjectRule,
  async run(input, { jmap, signal, attempt }) {
    const prepared = await prepare(
      jmap,
      signal,
      input.reply_to_email_id ? [input.reply_to_email_id] : [],
    );
    const { email } = draftBody(prepared, input);
    const [result] = await jmap.call(
      ["mail"],
      [["Email/set", { create: { draft: email } }]],
      signal,
      { attempt },
    );
    return { email_id: created(result, "draft") };
  },
});

export const updateDraft = tool({
  name: "pim_update_draft",
  effect: "change",
  description: `Replace a draft's recipients, subject and body. cc and bcc stay when they are left out; pass [] to remove them. The sender, the reply headers, the mailboxes, the flags and the tags stay, unless identity_id or reply_to_email_id changes them. The thread_id can change: always for a draft that is not a reply, and for a reply when its subject changes. A draft with an attachment, more than one part, an HTML part or a header that this tool would lose is refused with DRAFT_CONTENT_REFUSED and stays as it is. Emails cannot be edited in place, so the server stores a new draft and then deletes the old one: use the returned email_id from now on. If the old one is not deleted, the error names the new draft in details.email_id and the old one in details.old_email_id. Only drafts in the Drafts mailbox are accepted. ${replyNote}`,
  input: { email_id: id, ...compose },
  check: subjectRule,
  async run(input, { jmap, signal, attempt }) {
    const ids = [
      input.email_id,
      ...(input.reply_to_email_id ? [input.reply_to_email_id] : []),
    ];
    const { old, answer, email_id } = await inReadState(attempt, async () => {
      const prepared = await prepare(
        jmap,
        signal,
        ids,
        Object.keys(draftContent.shape),
      );
      const old = requirePlainDraft(prepared, input.email_id);
      const { email } = draftBody(prepared, input, old);
      const [answer] = await jmap.call(
        ["mail"],
        [
          [
            "Email/set",
            { ifInState: prepared.state, create: { draft: email } },
          ],
        ],
        signal,
        { attempt },
      );
      return { old, answer, email_id: created(answer, "draft") };
    });

    const left: WriteDetails = {
      applied: ["store_draft"],
      stopped_at: "delete_old_draft",
      email_id,
      old_email_id: old.id,
    };
    attempt.details = left;
    attempt.dispatched = false;
    const deleteOld = async (ifInState: string) => {
      const [result] = await jmap.call(
        ["mail"],
        [["Email/set", { ifInState, destroy: [old.id] }]],
        signal,
        { attempt },
      );
      single(result, "destroyed", old.id);
    };
    try {
      await deleteOld(newState(answer)).catch(async (error: unknown) => {
        if (safeError(error).code !== "STATE_CHANGED") throw error;
        attempt.dispatched = false;
        // New mail changes the state too, so only a change to one of the drafts stops this.
        const now = await prepare(jmap, signal, [old.id, email_id]);
        const { mailboxIds, keywords } = now.email(email_id);
        if (
          !isDeepStrictEqual(now.email(old.id), old) ||
          !isDeepStrictEqual(mailboxIds, old.mailboxIds) ||
          !isDeepStrictEqual(keywords, old.keywords)
        )
          throw error;
        await deleteOld(now.state);
      });
    } catch (error) {
      throw stoppedWrite(error, left, attempt.dispatched);
    }
    return { email_id, replaced: old.id };
  },
});

export const deleteDraft = tool({
  name: "pim_delete_draft",
  effect: "destroy",
  description:
    "Permanently delete a draft. Only drafts in the Drafts mailbox are accepted.",
  input: { email_id: id },
  idempotent: true,
  run: (input, { jmap, signal, attempt }) =>
    inReadState(attempt, async () => {
      const prepared = await prepare(jmap, signal, [input.email_id]);
      requireDraft(prepared, input.email_id);
      const [result] = await jmap.call(
        ["mail"],
        [
          [
            "Email/set",
            { ifInState: prepared.state, destroy: [input.email_id] },
          ],
        ],
        signal,
        { attempt },
      );
      single(result, "destroyed", input.email_id);
      return { deleted: input.email_id };
    }),
});

interface Submission {
  identityId: string;
  addresses: string[];
  email: { id: string } | { create: Record<string, unknown> };
}

async function submit(
  { jmap, signal, attempt }: ToolContext,
  { drafts, sent }: Prepared,
  { identityId, addresses, email }: Submission,
) {
  const store: Call[] =
    "create" in email
      ? [["Email/set", { create: { draft: email.create } }]]
      : [];
  const answers = await jmap.answers(
    ["mail", "submission"],
    [
      ...store,
      [
        "EmailSubmission/set",
        {
          create: {
            send: { identityId, emailId: "id" in email ? email.id : "#draft" },
          },
          onSuccessUpdateEmail: {
            "#send": {
              [`mailboxIds/${drafts}`]: null,
              [`mailboxIds/${sent}`]: true,
              "keywords/$draft": null,
            },
          },
        },
      ],
      [
        "EmailSubmission/get",
        { ids: ["#send"], properties: ["deliveryStatus"] },
      ],
    ],
    signal,
    { attempt },
  );
  const before: Step[] = "create" in email ? ["store_draft"] : [];
  const email_id =
    "id" in email ? email.id : created(argsOf(answers.shift()?.[0]), "draft");
  const [submission, status] = answers;
  const refusedByAll = (recipients: Recipient[]) =>
    new SafeError("RECIPIENTS_REFUSED", {
      applied: before,
      stopped_at: "submit",
      email_id,
      recipients,
    });

  let submission_id: string;
  try {
    submission_id = created(argsOf(submission?.[0]), "send");
  } catch (error) {
    if (error instanceof SafeError && error.code === "RECIPIENTS_REFUSED")
      throw refusedByAll(recipientsOf(addresses, {}));
    throw stoppedWrite(error, {
      applied: before,
      stopped_at: "submit",
      email_id,
    });
  }
  const ids = { email_id, submission_id };

  let applied: Step[] = [...before, "submit"];
  let filing: SafeError | undefined;
  try {
    single(argsOf(submission?.[1]), "updated", email_id);
    applied = [...applied, "file_in_sent"];
  } catch (error) {
    filing = safeError(error);
  }

  let deliveries: Deliveries;
  try {
    deliveries = deliveriesOf(argsOf(status?.[0]));
  } catch (error) {
    throw stoppedWrite(error, {
      applied,
      stopped_at: "check_recipients",
      ...ids,
    });
  }
  const recipients = recipientsOf(addresses, deliveries);

  if (nobodyAccepted(deliveries)) {
    const left: WriteDetails = {
      applied,
      stopped_at: "return_to_drafts",
      ...ids,
      recipients,
    };
    attempt.details = left;
    try {
      const [answer] = await jmap.call(
        ["mail"],
        [
          [
            "Email/set",
            {
              update: {
                [email_id]: {
                  [`mailboxIds/${drafts}`]: true,
                  [`mailboxIds/${sent}`]: null,
                  "keywords/$draft": true,
                },
              },
            },
          ],
        ],
        signal,
        { attempt },
      );
      single(answer, "updated", email_id);
    } catch (error) {
      throw stoppedWrite(error, left);
    }
    throw refusedByAll(recipients);
  }
  if (filing)
    throw stoppedWrite(filing, {
      applied,
      stopped_at: "file_in_sent",
      ...ids,
      recipients,
    });
  return { ...ids, recipients };
}

const addressesOf = (
  email: Partial<Record<"to" | "cc" | "bcc", z.infer<typeof addressList>>>,
) =>
  [email.to, email.cc, email.bcc].flatMap((list) =>
    (list ?? []).map((person) => person.email ?? ""),
  );

const sendNote =
  "Sends real mail at once; it cannot be recalled. recipients lists each address as queued or refused. A refusal carries the server's smtp_reply; without one the address was dropped as invalid. Queued is not delivered: another mail server can still refuse the email later. When every recipient is refused, the call fails with RECIPIENTS_REFUSED and the email is in Drafts. Not idempotent. On an error whose details.applied lists submit, send again only to recipients that details lists as refused. On any other WRITE_OUTCOME_UNKNOWN, check Sent before retrying or it may be sent twice: an email there was submitted, though its recipients may have refused it.";

export const sendDraft = tool({
  name: "pim_send_draft",
  effect: "send",
  description: `Send an existing draft from the Drafts mailbox and move it to Sent. A draft with several To, Cc or Bcc headers is refused (DRAFT_CONTENT_REFUSED), because the server reads only the last of each and can show a hidden recipient to the others. The identity defaults to the one with the address in the draft's From. When there is none, the call is refused with IDENTITY_REQUIRED, and identity_id then names the identity whose address the mail servers see and to which bounces go, while From stays as it is. ${sendNote}`,
  input: { email_id: id, identity_id: id.optional() },
  async run(input, context) {
    const { jmap, signal } = context;
    const prepared = await prepare(jmap, signal, [input.email_id], ["headers"]);
    const draft = requireDraft(prepared, input.email_id);
    // Stalwart removes only the last Bcc header before it sends, and shows only the last of each.
    const people = prepared
      .headers(input.email_id)
      .map(({ name }) => name.toLowerCase())
      .filter((name) => ["to", "cc", "bcc"].includes(name));
    if (new Set(people).size < people.length)
      throw new SafeError("DRAFT_CONTENT_REFUSED");
    const identity = input.identity_id
      ? identityFor(prepared, input.identity_id)
      : identityOf(prepared, draft);
    return submit(context, prepared, {
      identityId: identity.id,
      addresses: addressesOf(draft),
      email: { id: input.email_id },
    });
  },
});

export const sendEmail = tool({
  name: "pim_send_email",
  effect: "send",
  description: `Compose a plain-text email and send it in one step; it is stored in Sent. ${replyNote} If the server stores the email but refuses to send it, it stays in Drafts as details.email_id: send that draft instead of repeating this call. ${sendNote}`,
  input: compose,
  check: subjectRule,
  async run(input, context) {
    const { jmap, signal } = context;
    const prepared = await prepare(
      jmap,
      signal,
      input.reply_to_email_id ? [input.reply_to_email_id] : [],
    );
    const { identity, email } = draftBody(prepared, input);
    return submit(context, prepared, {
      identityId: identity.id,
      addresses: addressesOf(input),
      email: { create: email },
    });
  },
});
