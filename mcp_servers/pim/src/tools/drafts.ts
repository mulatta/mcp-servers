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
import {
  attach,
  attachmentInputs,
  attachmentsNote,
  attachmentsRule,
  type Copy,
} from "./attachments.ts";
import { tool, type ToolContext } from "./define.ts";
import {
  contentOf,
  contentProperties,
  headersOf,
  draftPartProperties,
} from "./draft-content.ts";
import { edited, edits, editsNote } from "./edits.ts";
import { correspondentProperties, everybody } from "./everybody.ts";
import { findEmails, foundEmails } from "./ids.ts";
import { forwardOf, forwardProperties } from "./forward.ts";
import { findRoles, foundRoles, requireRole } from "./mail-write.ts";
import { sendMark } from "./mail.ts";
import { originalOf, withOriginal, type Original } from "./original.ts";
import {
  deliveriesOf,
  nobodyAccepted,
  recipientsOf,
  reported,
  type Deliveries,
  type Recipient,
} from "./recipients.ts";
import { changesSomething, entry, expect, id, stateList } from "./schema.ts";
import { created, inReadState, newState, single } from "./set.ts";

const breaks = /[\p{Cc}\p{Zl}\p{Zp}]+/gu;
/**
 * The same value without line breaks and control characters. Stalwart 0.15.5
 * writes most headers as they come, so the line after a break would be another
 * header, such as a Bcc.
 */
function inOneLine<T>(value: T): T;
function inOneLine(value: unknown): unknown {
  if (typeof value === "string") return value.replace(breaks, " ");
  if (Array.isArray(value)) return value.map(inOneLine);
  if (typeof value !== "object" || value === null) return value;
  return Object.fromEntries(
    Object.entries(value).map(([key, each]) => [key, inOneLine(each)]),
  );
}
const line = (most: number) =>
  z
    .string()
    .max(most)
    .refine((text) => text === inOneLine(text), {
      error: "must be one line without control characters",
    });

const recipient = z.object({
  email: z.email().max(320),
  name: line(200).optional(),
});
const recipients = z.array(recipient).max(50);
const htmlBody = z.string().min(1).max(1_000_000);
const compose = {
  to: recipients.min(1),
  cc: recipients.optional(),
  bcc: recipients.optional(),
  subject: line(998).optional(),
  text_body: z.string().max(1_000_000),
  html_body: htmlBody.optional(),
  attachments: attachmentInputs.optional(),
  identity_id: id.optional(),
  reply_to_email_id: id.optional(),
};
type Compose = z.infer<z.ZodObject<typeof compose>>;
const composeNew = {
  ...compose,
  to: compose.to.optional(),
  reply_all: z.boolean().optional(),
  forward_email_id: id.optional(),
};
type ComposeNew = z.infer<z.ZodObject<typeof composeNew>>;
const change = {
  ...compose,
  to: compose.to.optional(),
  text_body: compose.text_body.optional(),
  html_body: htmlBody.nullable().optional(),
  edits: edits.optional(),
};
type Change = z.infer<z.ZodObject<typeof change>>;
function changeRule(input: Change) {
  const { text_body, html_body, edits } = input;
  if (edits && (text_body !== undefined || html_body !== undefined))
    return "Give edits, or text_body and html_body, not both";
  if (edits?.some((edit) => edit.old === edit.new))
    return "An edit needs a new that differs from old";
  return (
    changesSomething("email_id")(input) ?? attachmentsRule(input.attachments)
  );
}
function composeNewRule(input: ComposeNew) {
  if (input.reply_all && !input.reply_to_email_id)
    return "reply_all needs reply_to_email_id";
  if (!input.to && !input.reply_all)
    return "Give to, or reply_all with reply_to_email_id";
  if (input.reply_to_email_id && input.forward_email_id)
    return "Give reply_to_email_id or forward_email_id, not both";
  if (
    input.subject === undefined &&
    !input.reply_to_email_id &&
    !input.forward_email_id
  )
    return "Give subject, reply_to_email_id or forward_email_id";
  return attachmentsRule(input.attachments);
}

const roles = ["drafts", "sent"];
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
            bodyProperties: draftPartProperties,
            fetchTextBodyValues: true,
            fetchHTMLBodyValues: true,
          },
        ],
      ]
    : [];
  const [who, ...answers] = await jmap.call(
    ["mail", "submission"],
    [["Identity/get", { ids: null }], ...findRoles(roles), ...reads],
    signal,
  );
  const byRole = foundRoles(roles, answers);
  const [real, emails] = answers.slice(roles.length);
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
    drafts: requireRole(byRole, "drafts"),
    sent: requireRole(byRole, "sent"),
    identities: expect(identities, who).list,
    raw: found,
    email: (emailId: string) => expect(stored, found(emailId)),
    headers: (emailId: string) => headersOf(found(emailId)),
    content: (emailId: string, keepsTo: boolean) =>
      contentOf(found(emailId), keepsTo),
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

const isDraft = (
  { keywords, mailboxIds }: Pick<Stored, "keywords" | "mailboxIds">,
  { drafts }: Prepared,
) => keywords?.$draft === true && mailboxIds?.[drafts] === true;

/** A draft in the Drafts mailbox, or NOT_A_DRAFT. */
function requireDraft(prepared: Prepared, emailId: string) {
  const email = prepared.email(emailId);
  if (!isDraft(email, prepared)) throw new SafeError("NOT_A_DRAFT");
  return email;
}

const withoutMark = ({
  [sendMark]: _mark,
  ...keywords
}: Record<string, boolean> = {}) => keywords;

interface Message extends Pick<Compose, "identity_id" | "reply_to_email_id"> {
  to: Stored["to"];
  cc?: Stored["cc"];
  bcc?: Stored["bcc"];
  subject?: string | null | undefined;
  references?: string[] | undefined;
  text_body: string;
  html_body?: string | null | undefined;
}

function draftBody(
  prepared: Prepared,
  input: Message,
  attachments: Copy[],
  old?: Stored,
) {
  const identity = identityFor(prepared, input.identity_id);
  const original = input.reply_to_email_id
    ? prepared.email(input.reply_to_email_id)
    : undefined;
  const parent = original?.messageId?.[0];
  const answer = /^re:/i.test(original?.subject ?? "")
    ? original!.subject!
    : `Re: ${original?.subject ?? ""}`.trimEnd();
  const people = (list: z.infer<typeof addressList>) =>
    (list ?? []).map((person) => ({
      name: person.name ?? null,
      email: person.email,
    }));
  const oldSender = input.identity_id ? undefined : old?.from;
  return {
    identity,
    email: {
      ...inOneLine({
        mailboxIds: old?.mailboxIds ?? { [prepared.drafts]: true },
        keywords: old
          ? withoutMark(old.keywords)
          : { $draft: true, $seen: true },
        from: people(oldSender?.length ? oldSender : [identity]),
        to: people(input.to),
        cc: people(input.cc ?? old?.cc),
        bcc: people(input.bcc ?? old?.bcc),
        subject: input.subject === undefined ? answer : input.subject,
        ...(parent
          ? {
              inReplyTo: [parent],
              references: [...(original?.references ?? []), parent],
            }
          : old && !original
            ? { inReplyTo: old.inReplyTo, references: old.references }
            : input.references
              ? { references: input.references }
              : {}),
        textBody: [{ partId: "body", type: "text/plain" }],
        ...(typeof input.html_body === "string"
          ? { htmlBody: [{ partId: "html", type: "text/html" }] }
          : {}),
        ...(attachments.length ? { attachments } : {}),
      }),
      bodyValues: {
        body: { value: input.text_body },
        ...(typeof input.html_body === "string"
          ? { html: { value: input.html_body } }
          : {}),
      },
    },
  };
}

async function composed(input: ComposeNew, { jmap, signal }: ToolContext) {
  const attachments = await attach(jmap, signal, input.attachments);
  const {
    reply_to_email_id: answered,
    reply_all,
    forward_email_id: forwarded,
  } = input;
  const source = answered ?? forwarded;
  const prepared = await prepare(
    jmap,
    signal,
    source ? [source] : [],
    forwarded ? forwardProperties : reply_all ? correspondentProperties : [],
  );
  const own = prepared.identities.map(({ email }) => email);
  const people =
    answered && reply_all
      ? everybody(
          prepared.raw(answered),
          prepared.email(answered).mailboxIds?.[prepared.sent] === true,
          own,
          input,
        )
      : { to: input.to ?? [] };
  const forward = forwarded && forwardOf(prepared.raw(forwarded), input);
  const { identity, email } = draftBody(
    prepared,
    { ...input, ...people, ...(forward ? forward.message : {}) },
    forward ? [...forward.attachments, ...attachments] : attachments,
  );
  const original: Original | undefined = source
    ? { flag: forwarded ? "forwarded" : "answered", email_id: source }
    : undefined;
  return {
    prepared,
    identity,
    email,
    original,
  };
}

const contentNote = `text_body is plain text. html_body is the same message as HTML and goes beside it: most mail clients show the HTML, the others the text. ${attachmentsNote}`;
const replyNote =
  "With reply_to_email_id the draft threads under that email and takes 'Re: <subject>' unless subject is given.";
const replyAllNote =
  "to may be left out only with reply_all, which needs reply_to_email_id. reply_all answers Reply-To, or else the sender, together with everybody in To, and copies everybody in Cc. The identities of this account are left out, and each address gets the email once. People in to, cc and bcc are added and stay where you put them. When the original is in Sent, the reply goes to its To and Cc again, and its Reply-To is ignored. Nobody from the Bcc of the original is added.";

const forwardNote =
  "forward_email_id forwards an email, and to is required then. The subject is 'Fwd: <subject>' unless subject is given. Below your text comes the original with its sender, date, subject, To and Cc, never its Bcc, and its whole text. When the original has HTML, the forward has an HTML version too: html_body, or else your text_body, and below it the original with its formatting, links and pictures. The attachments of the original go along, before yours and beyond their number of 20. A body part whose charset or encoding the mail server could not read, as undecoded in pim_get_email says, goes along as a file with its stored bytes too, such as original.html, because the quote lacks its letters. The quote is part of the request to the mail server, as text and as HTML. When that is larger than the mail server takes, 10 MB by default, the call fails with WRITE_REJECTED and details.size. Give either reply_to_email_id or forward_email_id.";

export const createDraft = tool({
  name: "pim_create_draft",
  effect: "change",
  description: `Save a new draft in the Drafts mailbox; nothing is sent. From is the identity (identity_id, default the first from pim_list_identities). ${contentNote} ${replyNote} ${replyAllNote} ${forwardNote} pim_get_email shows whom the draft goes to. Not idempotent: on WRITE_OUTCOME_UNKNOWN, search Drafts before retrying.`,
  input: composeNew,
  check: composeNewRule,
  async run(input, context) {
    const { jmap, signal, attempt } = context;
    const { email } = await composed(input, context);
    const [result] = await jmap.call(
      ["mail"],
      [["Email/set", { create: { draft: email } }]],
      signal,
      { attempt },
    );
    return { email_id: created(result, "draft") };
  },
});

function bodiesAfter(
  input: Change,
  { hasHtml, ...stored }: ReturnType<typeof contentOf>,
) {
  if (hasHtml && input.text_body !== undefined && input.html_body === undefined)
    throw new SafeError("HTML_BODY_REQUIRED");
  const { text, html } = edited(
    {
      text: input.text_body ?? stored.text(),
      html: input.html_body === undefined ? stored.html() : input.html_body,
    },
    input.edits ?? [],
  );
  return { text_body: text, html_body: html };
}

export const updateDraft = tool({
  name: "pim_update_draft",
  effect: "change",
  description: `Change a draft. Only what the call names changes, and the rest stays: to, cc, bcc, subject, the text, the HTML with its formatting, signature and pictures, and the attachments. ${editsNote} text_body and html_body replace a whole body instead and exclude edits. When the draft has an HTML body, text_body alone is refused with HTML_BODY_REQUIRED, because mail clients would go on showing the old HTML: give html_body too, or null to remove the HTML and its formatting. With html_body alone the text stays, so give both when the wording changes. Pass [] to remove every cc, bcc or attachment. attachments is the whole new list: name the parts to keep in it, with the email_id of this draft. When the draft has an attached email, such as a message/rfc822 part, the call is refused with ATTACHMENTS_REQUIRED unless it gives attachments. The sender, the reply headers, the mailboxes, the flags and the tags stay, unless identity_id or reply_to_email_id changes them. With reply_to_email_id the draft threads under that email when its subject fits, so give 'Re: <subject>' as subject too. The thread_id can change: always for a draft that is no reply or forward, and for these when the subject changes. In a forward, text_body and html_body also replace the quoted original, so use edits there. A draft with other parts than one text, one HTML version of it and attachments, or with a header that this tool would lose, is refused with DRAFT_CONTENT_REFUSED and stays as it is. Emails cannot be edited in place, so the server stores a new draft and then deletes the old one: use the returned email_id from now on. If the old one is not deleted, the error names the new draft in details.email_id and the old one in details.old_email_id. Only drafts in the Drafts mailbox are accepted. The new draft can be sent even when the old one was refused with SEND_UNFINISHED, so first make sure that the old one was not sent. For a new draft without another change, repeat its subject. ${contentNote}`,
  input: { email_id: id, ...change },
  check: changeRule,
  async run(input, { jmap, signal, attempt }) {
    const ids = [
      input.email_id,
      ...(input.reply_to_email_id ? [input.reply_to_email_id] : []),
    ];
    const named =
      input.attachments && (await attach(jmap, signal, input.attachments));
    const { old, answer, email_id } = await inReadState(attempt, async () => {
      const prepared = await prepare(jmap, signal, ids, contentProperties);
      const old = requireDraft(prepared, input.email_id);
      const content = prepared.content(input.email_id, !input.to);
      const message = {
        ...input,
        ...bodiesAfter(input, content),
        to: input.to ?? old.to,
        subject: input.subject ?? old.subject ?? null,
      };
      const files = named ?? content.attachments;
      if (!files) throw new SafeError("ATTACHMENTS_REQUIRED");
      const { email } = draftBody(prepared, message, files, old);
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
          !isDeepStrictEqual(keywords, withoutMark(old.keywords))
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

const markPath = `keywords/${sendMark}`;

async function claimDraft(
  context: ToolContext,
  prepared: Prepared,
  email_id: string,
) {
  const { jmap, signal, attempt } = context;
  const left: WriteDetails = {
    applied: [],
    stopped_at: "claim_draft",
    email_id,
  };
  attempt.details = left;
  try {
    const [answer, now] = await jmap.call(
      ["mail"],
      [
        [
          "Email/set",
          {
            ifInState: prepared.state,
            update: { [email_id]: { [markPath]: true } },
          },
        ],
        [
          "Email/get",
          { ids: [email_id], properties: ["mailboxIds", "keywords"] },
        ],
      ],
      signal,
      { attempt },
    );
    single(answer, "updated", email_id);
    // Stalwart also confirms a mark that another call added after the check of the state.
    if (newState(answer) === prepared.state)
      throw new SafeError("SEND_UNFINISHED");
    const marked = entry(expect(stateList, now).list, email_id);
    if (marked && isDraft(expect(stored, marked), prepared)) return;
  } catch (error) {
    const stopped = stoppedWrite(error, left, attempt.dispatched);
    // Stalwart refuses a write to an email that another write changes at the same moment.
    throw stopped.code === "WRITE_REJECTED"
      ? new SafeError("STATE_CHANGED")
      : stopped;
  }
  await releaseDraft(context, email_id);
  throw new SafeError("NOT_A_DRAFT");
}

async function releaseDraft(
  { jmap, signal, attempt }: ToolContext,
  email_id: string,
  applied: Step[] = ["claim_draft"],
) {
  const left: WriteDetails = {
    applied,
    stopped_at: "release_draft",
    email_id,
  };
  attempt.details = left;
  attempt.dispatched = false;
  try {
    const [answer] = await jmap.call(
      ["mail"],
      [["Email/set", { update: { [email_id]: { [markPath]: null } } }]],
      signal,
      { attempt },
    );
    single(answer, "updated", email_id);
  } catch (error) {
    throw stoppedWrite(error, left, attempt.dispatched);
  }
}

interface Submission {
  identityId: string;
  addresses: string[];
  email: { id: string } | { create: Record<string, unknown> };
}

async function submit(
  context: ToolContext,
  { drafts, sent }: Prepared,
  { identityId, addresses, email }: Submission,
) {
  const { jmap, signal, attempt } = context;
  const store: Call[] =
    "create" in email
      ? [["Email/set", { create: { draft: email.create } }]]
      : [];
  const before: Step[] = "create" in email ? ["store_draft"] : [];
  const marked: Step[] = "create" in email ? ["store_draft"] : ["claim_draft"];
  const atSubmit = (email_id: string, applied: Step[]): WriteDetails => ({
    applied,
    stopped_at: "submit",
    email_id,
  });
  const notSubmitted = async (email_id: string, cause: unknown) => {
    const { dispatched } = attempt;
    const stopped = stoppedWrite(cause, atSubmit(email_id, marked), dispatched);
    if (stopped.code === "WRITE_OUTCOME_UNKNOWN") return stopped;
    await releaseDraft(context, email_id, marked);
    return stoppedWrite(cause, atSubmit(email_id, before), dispatched);
  };

  if ("id" in email) attempt.details = atSubmit(email.id, marked);
  attempt.dispatched = false;
  const answers = await jmap
    .answers(
      ["mail", "submission"],
      [
        ...store,
        [
          "EmailSubmission/set",
          {
            create: {
              send: {
                identityId,
                emailId: "id" in email ? email.id : "#draft",
              },
            },
            onSuccessUpdateEmail: {
              "#send": {
                [`mailboxIds/${drafts}`]: null,
                [`mailboxIds/${sent}`]: true,
                "keywords/$draft": null,
                [markPath]: null,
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
    )
    .catch(async (error: unknown) => {
      throw "id" in email ? await notSubmitted(email.id, error) : error;
    });
  const email_id =
    "id" in email ? email.id : created(argsOf(answers.shift()?.[0]), "draft");
  const [submission, status] = answers;
  const refusedByAll = (recipients: Recipient[]) =>
    new SafeError("RECIPIENTS_REFUSED", {
      ...atSubmit(email_id, before),
      recipients,
    });

  let submission_id: string;
  try {
    submission_id = created(argsOf(submission?.[0]), "send");
  } catch (error) {
    const stopped = await notSubmitted(email_id, error);
    throw safeError(error).code === "RECIPIENTS_REFUSED"
      ? refusedByAll(recipientsOf(addresses, {}))
      : stopped;
  }
  const ids = { email_id, submission_id };

  let applied: Step[] = [...marked, "submit"];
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
                  // Filing in Sent removed the mark, so one that is there now belongs to another call.
                  ...(filing ? { [markPath]: null } : {}),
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
  "Sends real mail at once; it cannot be recalled. recipients lists each address as queued or refused. A refusal carries the server's smtp_reply; without one the address was dropped as invalid. Queued is not delivered: another mail server can still refuse the email later. When every recipient is refused, the call fails with RECIPIENTS_REFUSED and the email is in Drafts. Not idempotent. On an error whose details.applied lists submit, send again only to recipients that details lists as refused. On any other WRITE_OUTCOME_UNKNOWN the email may have been sent: look in Sent, where an email was submitted though its recipients may have refused it, and ask the account's owner before sending again. When details.stopped_at is claim_draft or release_draft, nothing was submitted. After a reply or a forward is sent, its original gets the flag answered or the keyword $forwarded, and original.status says how that went: marked; not_found, when no email in the thread of the sent one has the Message-ID of the original; or failed with a reason. The email was sent in each case, so do not send it again.";

export const sendDraft = tool({
  name: "pim_send_draft",
  effect: "send",
  description: `Send an existing draft from the Drafts mailbox and move it to Sent. Several calls at once send a draft one time. A draft whose earlier send has no confirmed end is refused with SEND_UNFINISHED, also after a WRITE_OUTCOME_UNKNOWN; pim_update_draft makes a new draft that can be sent. A draft with several To, Cc or Bcc headers is refused (DRAFT_CONTENT_REFUSED), because the server reads only the last of each and can show a hidden recipient to the others. The identity defaults to the one with the address in the draft's From. When there is none, the call is refused with IDENTITY_REQUIRED, and identity_id then names the identity whose address the mail servers see and to which bounces go, while From stays as it is. ${sendNote}`,
  input: { email_id: id, identity_id: id.optional() },
  async run(input, context) {
    const { jmap, signal, attempt } = context;
    const { prepared, draft, identity } = await inReadState(
      attempt,
      async () => {
        const prepared = await prepare(
          jmap,
          signal,
          [input.email_id],
          ["headers"],
        );
        const draft = requireDraft(prepared, input.email_id);
        if (draft.keywords?.[sendMark]) throw new SafeError("SEND_UNFINISHED");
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
        await claimDraft(context, prepared, input.email_id);
        return { prepared, draft, identity };
      },
    );
    const sent = await submit(context, prepared, {
      identityId: identity.id,
      addresses: addressesOf(draft),
      email: { id: input.email_id },
    });
    return withOriginal(context, sent, originalOf(draft));
  },
});

export const sendEmail = tool({
  name: "pim_send_email",
  effect: "send",
  description: `Compose an email and send it in one step; it is stored in Sent. ${contentNote} ${replyNote} ${replyAllNote} ${forwardNote} If the server stores the email but refuses to send it, it stays in Drafts as details.email_id: send that draft instead of repeating this call. ${sendNote}`,
  input: composeNew,
  check: composeNewRule,
  async run(input, context) {
    const { prepared, identity, email, original } = await composed(
      input,
      context,
    );
    const sent = await submit(context, prepared, {
      identityId: identity.id,
      addresses: addressesOf(email),
      email: {
        create: { ...email, keywords: { ...email.keywords, [sendMark]: true } },
      },
    });
    return withOriginal(context, sent, original);
  },
});
