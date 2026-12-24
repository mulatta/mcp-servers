import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Call } from "../jmap/client.ts";
import { decodeCursor, nextCursor } from "./cursor.ts";
import { tool } from "./define.ts";
import { findEmails, foundEmails, requireShortId } from "./ids.ts";
import {
  entry,
  expect,
  getList,
  id,
  queryPage,
  trueKeys,
  utcDate,
} from "./schema.ts";
import { htmlToText } from "./text.ts";

/** Bulwark stores its tags as the keyword `$label:<id>`. */
export const tagPrefix = "$label:";
export const tagId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,62}$/);
const systemFlags = {
  seen: "$seen",
  flagged: "$flagged",
  answered: "$answered",
  draft: "$draft",
};

const address = z.object({
  name: z.string().nullable().optional(),
  email: z.string().nullable(),
});
const addresses = z.array(address).nullable().optional();
export const summaryProperties = [
  "threadId",
  "mailboxIds",
  "keywords",
  "from",
  "to",
  "subject",
  "receivedAt",
  "preview",
  "hasAttachment",
  "size",
];
const emailSummary = z.object({
  id: z.string(),
  threadId: z.string(),
  mailboxIds: z.record(z.string(), z.boolean()),
  keywords: z.record(z.string(), z.boolean()),
  from: addresses,
  to: addresses,
  subject: z.string().nullable(),
  receivedAt: z.string(),
  preview: z.string().optional(),
  hasAttachment: z.boolean(),
  size: z.number().int().nonnegative(),
});

const people = (list: z.infer<typeof addresses>) =>
  (list ?? []).map((entry) => ({
    name: entry.name ?? null,
    email: entry.email,
  }));

export function summarize(value: unknown) {
  const email = expect(emailSummary, value);
  const keywords = Object.keys(email.keywords).filter(
    (key) => email.keywords[key],
  );
  const system = new Set<string>(Object.values(systemFlags));
  return {
    email_id: email.id,
    thread_id: email.threadId,
    mailbox_ids: trueKeys(email.mailboxIds),
    from: people(email.from),
    to: people(email.to),
    subject: email.subject,
    received_at: email.receivedAt,
    preview: email.preview ?? null,
    has_attachment: email.hasAttachment,
    size: email.size,
    flags: {
      seen: keywords.includes(systemFlags.seen),
      flagged: keywords.includes(systemFlags.flagged),
      answered: keywords.includes(systemFlags.answered),
      draft: keywords.includes(systemFlags.draft),
    },
    tags: keywords
      .filter((key) => key.startsWith(tagPrefix))
      .map((key) => key.slice(tagPrefix.length))
      .sort(),
    keywords: keywords
      .filter((key) => !key.startsWith(tagPrefix) && !system.has(key))
      .sort(),
  };
}

const summaries = (list: z.infer<typeof getList>["list"], ids: string[]) =>
  ids.flatMap((emailId) => {
    const found = entry(list, emailId);
    return found ? [summarize(found)] : [];
  });

const searchInput = {
  mailbox_id: id.optional(),
  text: z.string().min(1).max(500).optional(),
  from: z.string().min(1).max(500).optional(),
  to: z.string().min(1).max(500).optional(),
  subject: z.string().min(1).max(500).optional(),
  after: utcDate.optional(),
  before: utcDate.optional(),
  tag: tagId.optional(),
  unread: z.boolean().optional(),
  flagged: z.boolean().optional(),
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
};
type SearchInput = z.infer<z.ZodObject<typeof searchInput>>;

// On PostgreSQL, Stalwart 0.15 finds an English word by its stem in English mail only, and in other mail only when the query names another language.
const inAnyLanguage = (key: "text" | "subject", value: string) => ({
  operator: "OR",
  conditions: ["en", "ko"].map((language) => ({
    [key]: `${language}:${value}`,
  })),
});

function filterOf(input: SearchInput) {
  const conditions: Record<string, unknown>[] = [];
  if (input.mailbox_id) conditions.push({ inMailbox: input.mailbox_id });
  for (const key of ["text", "subject"] as const)
    if (input[key] !== undefined)
      conditions.push(inAnyLanguage(key, input[key]));
  for (const key of ["from", "to", "after", "before"] as const)
    if (input[key] !== undefined) conditions.push({ [key]: input[key] });
  if (input.tag) conditions.push({ hasKeyword: `${tagPrefix}${input.tag}` });
  if (input.unread !== undefined)
    conditions.push({
      [input.unread ? "notKeyword" : "hasKeyword"]: systemFlags.seen,
    });
  if (input.flagged !== undefined)
    conditions.push({
      [input.flagged ? "hasKeyword" : "notKeyword"]: systemFlags.flagged,
    });
  // Stalwart rejects `filter: null`; no conditions means no filter at all.
  return conditions.length ? { filter: { operator: "AND", conditions } } : {};
}

export const searchEmails = tool({
  name: "pim_search_emails",
  effect: "read",
  description:
    "Search emails, newest first. All given filters must match: mailbox_id, text (anywhere), from, to, subject, after/before (received, ISO 8601), tag (a Bulwark tag ID), unread, flagged. text and subject ignore common English words (it, for, the) beside another word, so 'IT audit' finds every audit; alone, such a word finds only mail that is not in English, and with text also mail that has it in a name or address. No filter finds the words of a part in brackets at the start of a subject, such as [Notice]: search by from or date instead and read the subjects. text sees only the first 650,000 bytes of a body, and does not say when it misses a later word. Returns summaries with flags, tags and other keywords; read one with pim_get_email. Pass next_cursor with the same filters and limit for the next page; positions shift if mail arrives meanwhile.",
  input: searchInput,
  async run(input, { jmap, signal }) {
    const position = decodeCursor("pim_search_emails", input);
    const mailbox = input.mailbox_id;
    if (mailbox) requireShortId(mailbox);
    const exists: Call[] = mailbox
      ? [["Mailbox/get", { ids: [mailbox], properties: ["role"] }]]
      : [];
    const [query, get, boxes] = await jmap.call(
      ["mail"],
      [
        [
          "Email/query",
          {
            ...filterOf(input),
            sort: [{ property: "receivedAt", isAscending: false }],
            position,
            limit: input.limit,
            calculateTotal: true,
          },
        ],
        [
          "Email/get",
          {
            "#ids": { resultOf: "c0", name: "Email/query", path: "/ids" },
            properties: summaryProperties,
          },
        ],
        ...exists,
      ],
      signal,
    );
    if (mailbox && !entry(expect(getList, boxes).list, mailbox))
      throw new SafeError("NOT_FOUND");
    const page = expect(queryPage, query);
    const { list } = expect(getList, get);
    return {
      items: summaries(list, page.ids),
      total: page.total ?? null,
      next_cursor: nextCursor(
        "pim_search_emails",
        input,
        page.position,
        page.ids.length,
        page.total,
      ),
    };
  },
});

const bodyPart = z.object({
  partId: z.string().nullable(),
  type: z.string(),
  charset: z.string().nullish(),
});
const attachment = z.object({
  blobId: z.string().nullable(),
  name: z.string().nullable(),
  type: z.string(),
  size: z.number().int().nonnegative(),
});
const bodyValue = z.object({
  value: z.string(),
  isTruncated: z.boolean(),
  isEncodingProblem: z.boolean().optional(),
});
const namesOtherCharset = (html: string) =>
  /<meta\b[^<>]*\bcharset\s*=\s*["']?\s*(?!utf-?8\b)[\w-]/i.test(html);
/**
 * Stalwart does not report an unknown charset, but its characters become
 * U+FFFD. It reports us-ascii for a part whose header names no charset, reads
 * it as UTF-8 and does not look for a charset in the HTML.
 */
export const isUndecoded = (
  {
    type,
    charset,
  }: { type: string | null; charset?: string | null | undefined },
  { value, isEncodingProblem }: z.infer<typeof bodyValue>,
) =>
  isEncodingProblem === true ||
  value.includes("\uFFFD") ||
  (type === "text/html" &&
    (!charset || charset === "us-ascii") &&
    /[^\x00-\x7f]|\x1b/.test(value) &&
    namesOtherCharset(value));
const fullEmail = z.object({
  cc: addresses,
  bcc: addresses,
  replyTo: addresses,
  sentAt: z.string().nullable(),
  messageId: z.array(z.string()).nullable(),
  inReplyTo: z.array(z.string()).nullable(),
  references: z.array(z.string()).nullable(),
  textBody: z.array(bodyPart),
  htmlBody: z.array(bodyPart).optional(),
  bodyValues: z.record(z.string(), bodyValue),
  attachments: z.array(attachment),
});

export const getEmail = tool({
  name: "pim_get_email",
  effect: "read",
  description:
    "Read one email by ID: summary fields plus cc, bcc, reply-to, message headers, the readable body and attachment metadata (attachment contents are not returned). An HTML-only body is converted to plain text. The body comes whole. include_html adds body.html, the HTML as it is stored, or null when the email has none; it is often many times longer than the text, so ask for it only when you need the formatting or the links. max_body_bytes is for a client that cannot take a long result: it cuts each part of the body there, so a body of several can be longer, and truncated says that one was cut. undecoded says that the mail server could not read the charset or the encoding of a part, so signs such as U+FFFD, or wrong letters, stand in place of the right ones. Do not take them for content. An email whose result would be larger than 16 MiB is refused with RESULT_TOO_LARGE.",
  input: {
    email_id: id,
    include_html: z.boolean().default(false),
    max_body_bytes: z.number().int().min(1000).optional(),
  },
  async run(input, { jmap, signal }) {
    const [result, emails] = await jmap.call(
      ["mail"],
      [
        [
          "Email/get",
          {
            ids: [input.email_id],
            properties: [
              ...summaryProperties,
              "cc",
              "bcc",
              "replyTo",
              "sentAt",
              "messageId",
              "inReplyTo",
              "references",
              "textBody",
              ...(input.include_html ? ["htmlBody"] : []),
              "attachments",
              "bodyValues",
            ],
            fetchTextBodyValues: true,
            ...(input.include_html ? { fetchHTMLBodyValues: true } : {}),
            maxBodyValueBytes: input.max_body_bytes,
          },
        ],
        findEmails([input.email_id]),
      ],
      signal,
    );
    foundEmails(emails, [input.email_id]);
    const { list } = expect(getList, result);
    const value = entry(list, input.email_id);
    if (!value) throw new SafeError("NOT_FOUND");
    const email = expect(fullEmail, value);
    const hasValue = (part: z.infer<typeof bodyPart>) =>
      !!part.partId && !!email.bodyValues[part.partId];
    const parts = email.textBody.filter(hasValue);
    const pages = (email.htmlBody ?? []).filter(
      (part) => part.type === "text/html" && hasValue(part),
    );
    const html = parts.some((part) => part.type === "text/html");
    const text = parts
      .map((part) => {
        const body = email.bodyValues[part.partId!]!.value;
        return part.type === "text/html" ? htmlToText(body) : body;
      })
      .join("\n\n");
    return {
      ...summarize(value),
      cc: people(email.cc),
      bcc: people(email.bcc),
      reply_to: people(email.replyTo),
      sent_at: email.sentAt,
      message_id: email.messageId?.[0] ?? null,
      in_reply_to: email.inReplyTo ?? [],
      references: email.references ?? [],
      body: {
        text,
        format: html ? "html_converted" : "text",
        truncated: [...parts, ...pages].some(
          (part) => email.bodyValues[part.partId!]!.isTruncated,
        ),
        undecoded: [...parts, ...pages].some((part) =>
          isUndecoded(part, email.bodyValues[part.partId!]!),
        ),
        ...(input.include_html
          ? {
              html: pages.length
                ? pages
                    .map((part) => email.bodyValues[part.partId!]!.value)
                    .join("\n")
                : null,
            }
          : {}),
      },
      attachments: email.attachments.map(({ blobId, name, type, size }) => ({
        blob_id: blobId,
        name,
        type,
        size,
      })),
    };
  },
});

const threadList = z.object({
  list: z.array(z.object({ id: z.string(), emailIds: z.array(z.string()) })),
});

export const getThread = tool({
  name: "pim_get_thread",
  effect: "read",
  description:
    "Read a conversation by thread ID: summaries of all its emails, oldest first.",
  input: { thread_id: id },
  async run(input, { jmap, signal }) {
    requireShortId(input.thread_id);
    const [thread, get] = await jmap.call(
      ["mail"],
      [
        ["Thread/get", { ids: [input.thread_id] }],
        [
          "Email/get",
          {
            "#ids": {
              resultOf: "c0",
              name: "Thread/get",
              path: "/list/*/emailIds",
            },
            properties: summaryProperties,
          },
        ],
      ],
      signal,
    );
    const found = entry(expect(threadList, thread).list, input.thread_id);
    if (!found) throw new SafeError("NOT_FOUND");
    return {
      thread_id: found.id,
      items: summaries(expect(getList, get).list, found.emailIds),
    };
  },
});

const identityList = z.object({
  list: z.array(
    z.object({ id: z.string(), name: z.string(), email: z.string() }),
  ),
});

export const listIdentities = tool({
  name: "pim_list_identities",
  effect: "read",
  description:
    "List the identities (From addresses) this account may send as. Drafts and sent mail use an identity ID.",
  input: {},
  async run(_input, { jmap, signal }) {
    const [result] = await jmap.call(
      ["mail", "submission"],
      [["Identity/get", { ids: null }]],
      signal,
    );
    return {
      items: expect(identityList, result).list.map((identity) => ({
        identity_id: identity.id,
        name: identity.name,
        email: identity.email,
      })),
    };
  },
});
