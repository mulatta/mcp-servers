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
import { requireRole } from "./mail-write.ts";
import {
  deliveriesOf,
  nobodyAccepted,
  recipientsOf,
  type Deliveries,
  type Recipient,
} from "./recipients.ts";
import { entry, expect, getList, id } from "./schema.ts";
import { created, single } from "./set.ts";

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
const hasSubject = (input: Compose) =>
  input.subject !== undefined || input.reply_to_email_id !== undefined;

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
  .array(z.object({ email: z.string().nullable() }))
  .nullable()
  .optional();
const stored = z.object({
  id: z.string(),
  subject: z.string().nullable().optional(),
  messageId: z.array(z.string()).nullable().optional(),
  references: z.array(z.string()).nullable().optional(),
  mailboxIds: z.record(z.string(), z.boolean()).optional(),
  keywords: z.record(z.string(), z.boolean()).optional(),
  from: addressList,
  to: addressList,
  cc: addressList,
  bcc: addressList,
});

/** Everything a draft or send needs to know before writing, in one read. */
async function prepare(jmap: Jmap, signal: AbortSignal, emailIds: string[]) {
  const [boxes, who, emails] = await jmap.call(
    ["mail", "submission"],
    [
      ["Mailbox/get", { ids: null, properties: ["role"] }],
      ["Identity/get", { ids: null }],
      [
        "Email/get",
        {
          ids: emailIds,
          properties: [
            "subject",
            "messageId",
            "references",
            "mailboxIds",
            "keywords",
            "from",
            "to",
            "cc",
            "bcc",
          ],
        },
      ],
    ],
    signal,
  );
  const roles = new Map<string, string>();
  for (const box of expect(mailboxes, boxes).list)
    if (box.role) roles.set(box.role, box.id);
  const { list } = expect(getList, emails);
  return {
    drafts: requireRole(roles, "drafts"),
    sent: requireRole(roles, "sent"),
    identities: expect(identities, who).list,
    email(emailId: string) {
      const found = entry(list, emailId);
      if (!found) throw new SafeError("NOT_FOUND");
      return expect(stored, found);
    },
  };
}
type Prepared = Awaited<ReturnType<typeof prepare>>;

function identityFor(
  prepared: Prepared,
  wanted: string | undefined,
  fromEmail?: string | null,
) {
  if (wanted) {
    const found = prepared.identities.find(
      (identity) => identity.id === wanted,
    );
    if (!found) throw new SafeError("NOT_FOUND");
    return found;
  }
  const found =
    prepared.identities.find(
      (identity) => fromEmail && identity.email === fromEmail,
    ) ?? prepared.identities[0];
  if (!found) throw new SafeError("UPSTREAM_CHANGED");
  return found;
}

/** A draft in the Drafts mailbox, or NOT_A_DRAFT. */
function requireDraft(prepared: Prepared, emailId: string) {
  const email = prepared.email(emailId);
  if (!email.keywords?.$draft || !email.mailboxIds?.[prepared.drafts])
    throw new SafeError("NOT_A_DRAFT");
  return email;
}

function draftBody(prepared: Prepared, input: Compose) {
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
  const people = (list: z.infer<typeof recipients> | undefined) =>
    (list ?? []).map((person) => ({
      name: person.name ?? null,
      email: person.email,
    }));
  return {
    identity,
    email: {
      mailboxIds: { [prepared.drafts]: true },
      keywords: { $draft: true, $seen: true },
      from: [{ name: identity.name, email: identity.email }],
      to: people(input.to),
      cc: people(input.cc),
      bcc: people(input.bcc),
      subject,
      ...(parent
        ? {
            inReplyTo: [parent],
            references: [...(original?.references ?? []), parent],
          }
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
  check: hasSubject,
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
  description: `Replace a draft's whole content (recipients, subject, body). Emails cannot be edited in place, so the server stores a new draft and deletes the old one: use the returned email_id from now on. Only drafts in the Drafts mailbox are accepted. ${replyNote}`,
  input: { email_id: id, ...compose },
  check: hasSubject,
  async run(input, { jmap, signal, attempt }) {
    const ids = [
      input.email_id,
      ...(input.reply_to_email_id ? [input.reply_to_email_id] : []),
    ];
    const prepared = await prepare(jmap, signal, ids);
    requireDraft(prepared, input.email_id);
    const { email } = draftBody(prepared, input);
    const [result] = await jmap.call(
      ["mail"],
      [["Email/set", { create: { draft: email }, destroy: [input.email_id] }]],
      signal,
      { attempt },
    );
    const emailId = created(result, "draft");
    single(result, "destroyed", input.email_id);
    return { email_id: emailId, replaced: input.email_id };
  },
});

export const deleteDraft = tool({
  name: "pim_delete_draft",
  effect: "destroy",
  description:
    "Permanently delete a draft. Only drafts in the Drafts mailbox are accepted.",
  input: { email_id: id },
  idempotent: true,
  async run(input, { jmap, signal, attempt }) {
    requireDraft(await prepare(jmap, signal, [input.email_id]), input.email_id);
    const [result] = await jmap.call(
      ["mail"],
      [["Email/set", { destroy: [input.email_id] }]],
      signal,
      { attempt },
    );
    single(result, "destroyed", input.email_id);
    return { deleted: input.email_id };
  },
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
  description: `Send an existing draft from the Drafts mailbox and move it to Sent. The identity defaults to the one matching the draft's From. ${sendNote}`,
  input: { email_id: id, identity_id: id.optional() },
  async run(input, context) {
    const { jmap, signal } = context;
    const prepared = await prepare(jmap, signal, [input.email_id]);
    const draft = requireDraft(prepared, input.email_id);
    const identity = identityFor(
      prepared,
      input.identity_id,
      draft.from?.[0]?.email,
    );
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
  check: hasSubject,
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
