import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Call } from "../jmap/client.ts";
import { attachments } from "./attachments.ts";
import { decodeCursor, nextCursor } from "./cursor.ts";
import { tool } from "./define.ts";
import { findEmails, foundEmails, requireShortId } from "./ids.ts";
import {
  entry,
  expect,
  getList,
  type Header,
  header,
  id,
  queryPage,
  sortOrder,
  trueKeys,
  utcDate,
} from "./schema.ts";
import { htmlToText, unwrapped } from "./text.ts";

/** Bulwark stores its tags as the keyword `$label:<id>`. */
export const tagPrefix = "$label:";
export const tagId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9/_.-]{0,62}$/);
export const sendMark = "$pim-sending";
const sendMarkNote =
  "flags.send_unfinished marks a draft that pim_send_draft or pim_send_email began to send without a confirmed end, so it may have been sent.";
const systemFlags = {
  seen: "$seen",
  flagged: "$flagged",
  answered: "$answered",
  draft: "$draft",
  send_unfinished: sendMark,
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
      send_unfinished: keywords.includes(systemFlags.send_unfinished),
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

const sortProperties = {
  received: "receivedAt",
  sent: "sentAt",
  size: "size",
  from: "from",
  to: "to",
  subject: "subject",
} as const;
const words = z.string().min(1).max(500);
// Stalwart 0.15 stores sizes on PostgreSQL in 32 bits, and a larger number wraps around to a negative one.
const maxSize = 2 ** 31 - 1;

const searchInput = {
  mailbox_id: id.optional(),
  not_in_mailbox_id: id.optional(),
  text: words.optional(),
  from: words.optional(),
  to: words.optional(),
  cc: words.optional(),
  bcc: words.optional(),
  subject: words.optional(),
  body: words.optional(),
  after: utcDate.optional(),
  before: utcDate.optional(),
  min_size: z.number().int().min(0).max(maxSize).optional(),
  max_size: z.number().int().min(1).max(maxSize).optional(),
  tag: tagId.optional(),
  // Stalwart cuts a keyword at 128 characters, and one of them can count as two here.
  keyword: z.string().min(1).max(256).optional(),
  unread: z.boolean().optional(),
  flagged: z.boolean().optional(),
  sort: z
    .enum(["received", "sent", "size", "from", "to", "subject"])
    .default("received"),
  order: sortOrder,
  limit: z.number().int().min(1).max(100).default(25),
  cursor: z.string().min(1).max(512).optional(),
};
type SearchInput = z.infer<z.ZodObject<typeof searchInput>>;

// On PostgreSQL, Stalwart 0.15 finds an English word by its stem in English mail only, and in other mail only when the query names another language.
const inAnyLanguage = (key: "text" | "subject" | "body", value: string) => ({
  operator: "OR",
  conditions: ["en", "ko"].map((language) => ({
    [key]: `${language}:${value}`,
  })),
});

function filterOf(input: SearchInput) {
  const conditions: Record<string, unknown>[] = [];
  if (input.mailbox_id) conditions.push({ inMailbox: input.mailbox_id });
  if (input.not_in_mailbox_id)
    conditions.push({
      operator: "NOT",
      conditions: [{ inMailbox: input.not_in_mailbox_id }],
    });
  for (const key of ["text", "subject", "body"] as const)
    if (input[key] !== undefined)
      conditions.push(inAnyLanguage(key, input[key]));
  for (const key of ["from", "to", "cc", "bcc", "after", "before"] as const)
    if (input[key] !== undefined) conditions.push({ [key]: input[key] });
  if (input.min_size !== undefined)
    conditions.push({ minSize: input.min_size });
  if (input.max_size !== undefined)
    conditions.push({ maxSize: input.max_size });
  if (input.tag) conditions.push({ hasKeyword: `${tagPrefix}${input.tag}` });
  if (input.keyword) conditions.push({ hasKeyword: input.keyword });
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

const newestFirst = { property: "receivedAt", isAscending: false };
const sortOf = ({ sort, order }: SearchInput) => [
  { property: sortProperties[sort], isAscending: order === "asc" },
  ...(sort === "received" ? [] : [newestFirst]),
];

export const searchEmails = tool({
  name: "pim_search_emails",
  effect: "read",
  description: `Search emails, newest received first. sort takes received, sent, size, from, to or subject, and order takes desc (default) or asc. from and to sort by one text of all the people in that field, each name before its address, so the people after the first one count too; subject sorts without Re: and Fwd:, and without a part in brackets at the start, such as [Notice]. Emails without the sorted value, such as a sent date, come first in desc and last in asc. Equal ones are newest received first. All given filters must match: mailbox_id, not_in_mailbox_id (leaves out all mail in that mailbox, also when it is in another one too), text (anywhere), from, to, cc, bcc, subject, body, after/before (received, ISO 8601), min_size (bytes, that size or larger), max_size (bytes, smaller than that), tag (a Bulwark tag ID), keyword (one of the result field keywords, in the same case), unread, flagged. Text filters match whole words, and an email address only in full. text, subject and body ignore common English words (it, for, the) beside another word, so 'IT audit' finds every audit; alone, such a word finds only mail that is not in English, and with text also mail that has it in a name or address. No filter finds the words of a part in brackets at the start of a subject, such as [Notice]: search by from or date instead and read the subjects. text and body see only the first 650,000 bytes of a body, and do not say when they miss a later word. Returns summaries with flags, tags and other keywords; read one with pim_get_email. ${sendMarkNote} Pass next_cursor with the same other inputs for the next page; positions shift if mail arrives meanwhile.`,
  input: searchInput,
  async run(input, { jmap, signal }) {
    const position = decodeCursor("pim_search_emails", input);
    const named = [input.mailbox_id, input.not_in_mailbox_id].filter(
      (mailbox) => mailbox !== undefined,
    );
    requireShortId(...named);
    const exist: Call[] = named.length
      ? [["Mailbox/get", { ids: named, properties: ["role"] }]]
      : [];
    const [query, get, boxes] = await jmap.call(
      ["mail"],
      [
        [
          "Email/query",
          {
            ...filterOf(input),
            sort: sortOf(input),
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
        ...exist,
      ],
      signal,
    );
    if (named.length) {
      const { list } = expect(getList, boxes);
      if (!named.every((mailbox) => entry(list, mailbox)))
        throw new SafeError("NOT_FOUND");
    }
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
  headers: z.array(header),
});
/** The text of a part, as every tool shows and keeps it. */
export const textOf = ({ headers }: { headers: Header[] }, value: string) =>
  unwrapped(
    value,
    headers.find(({ name }) => name.toLowerCase() === "content-type")?.value ??
      "",
  );
export const bodyValue = z.object({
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
const readable = z.object({
  textBody: z.array(bodyPart),
  htmlBody: z.array(bodyPart).optional(),
  bodyValues: z.record(z.string(), bodyValue),
});

/** The body as text, and the parts of its HTML version, of which some can be text. */
export function bodyOf(email: unknown) {
  const { textBody, htmlBody = [], bodyValues } = expect(readable, email);
  const read = (list: z.infer<typeof bodyPart>[]) =>
    list.flatMap((part) => {
      const body = part.partId && bodyValues[part.partId];
      if (!body) return [];
      const isHtml = part.type === "text/html";
      const value = isHtml ? body.value : textOf(part, body.value);
      return [{ ...body, value, isHtml, undecoded: isUndecoded(part, body) }];
    });
  const parts = read(textBody);
  const pages = read(htmlBody);
  return {
    text: parts
      .map(({ value, isHtml }) => (isHtml ? htmlToText(value) : value))
      .join("\n\n"),
    format: parts.some(({ isHtml }) => isHtml) ? "html_converted" : "text",
    truncated: [...parts, ...pages].some(({ isTruncated }) => isTruncated),
    undecoded: [...parts, ...pages].some(({ undecoded }) => undecoded),
    pages,
  };
}
const fullEmail = z.object({
  cc: addresses,
  bcc: addresses,
  replyTo: addresses,
  sentAt: z.string().nullable(),
  messageId: z.array(z.string()).nullable(),
  inReplyTo: z.array(z.string()).nullable(),
  references: z.array(z.string()).nullable(),
  attachments,
});

export const getEmail = tool({
  name: "pim_get_email",
  effect: "read",
  description: `Read one email by ID: summary fields plus cc, bcc, reply-to, message headers, the readable body and attachment metadata (pim_get_attachment reads the contents). ${sendMarkNote} An HTML-only body is converted to plain text, with the description of a picture in brackets; in a table a tab separates the columns, so two tabs in a row are an empty cell or a cell over two columns. A cell over several rows is only in its first one, and the later rows then miss a column. The body comes whole. include_html adds body.html, the HTML as it is stored, or null when the email has none; it is often many times longer than the text, so ask for it only when you need the formatting or the links. max_body_bytes is for a client that cannot take a long result: it cuts each part of the body there, so a body of several can be longer, and truncated says that one was cut. undecoded says that the mail server could not read the charset or the encoding of a part, so signs such as U+FFFD, or wrong letters, stand in place of the right ones. Do not take them for content. An email whose result would be larger than 16 MiB is refused with RESULT_TOO_LARGE.`,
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
            bodyProperties: [
              "partId",
              "blobId",
              "size",
              "name",
              "type",
              "charset",
              "disposition",
              "cid",
              "language",
              "location",
              "headers",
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
    const { pages, ...body } = bodyOf(value);
    const html = pages.flatMap(({ value, isHtml }) => (isHtml ? [value] : []));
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
        ...body,
        ...(input.include_html
          ? { html: html.length ? html.join("\n") : null }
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
  description: `Read a conversation by thread ID: summaries of all its emails, oldest first. ${sendMarkNote}`,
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
