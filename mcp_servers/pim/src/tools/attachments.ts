import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Call, Jmap } from "../jmap/client.ts";
import { tool } from "./define.ts";
import { findEmails, foundEmails } from "./ids.ts";
import { entry, expect, getList, header, id, type Header } from "./schema.ts";
import { created } from "./set.ts";
import { decodeText } from "./text.ts";

export const part = z.object({
  blobId: z.string().nullable(),
  name: z.string().nullable(),
  type: z.string(),
  charset: z.string().nullable(),
  disposition: z.string().nullish(),
  cid: z.string().nullish(),
  language: z.array(z.string()).nullish(),
  location: z.string().nullish(),
});
type Part = z.infer<typeof part>;
export const attachments = z.array(
  part.extend({ size: z.number().int().nonnegative() }),
);
export const storedPart = part.extend({ headers: z.array(header) });
export const partProperties = Object.keys(storedPart.shape);

function attachmentOf<T extends typeof part>(
  shape: T,
  email: unknown,
  blobId: string,
) {
  const found = expect(
    z.object({ attachments: z.array(shape) }),
    email,
  ).attachments.find((part) => part.blobId === blobId);
  if (!found) throw new SafeError("NOT_AN_ATTACHMENT");
  return found;
}

// RFC 2231 also writes a parameter as name*, and a long one in sections as name*0, name*1.
export const parameters = ({ value }: Header) =>
  value
    .replace(/"(?:[^"\\]|\\.)*"/gs, "")
    .split(";")
    .slice(1)
    .map((parameter) => parameter.split("=")[0]!.trim().toLowerCase())
    .filter((name) => !/\*[1-9]\d*\*?$/.test(name))
    .map((name) => name.split("*")[0]!);

export const isText = (type: string) => /^text\//i.test(type);
export const isEmail = (type: string) => /^message\//i.test(type);

// Stalwart writes every part but text in base64, which RFC 2046 forbids for message/rfc822.
const asFile = ({ name, type }: Pick<Part, "name" | "type">) =>
  isEmail(type)
    ? {
        name: /\.eml$/i.test(name ?? "") ? name : `${name || "message"}.eml`,
        type: "application/octet-stream",
      }
    : { name, type };

export const copyOf = ({
  blobId,
  name,
  type,
  charset,
  disposition,
  cid,
  language,
  location,
  headers,
}: z.infer<typeof storedPart>) => ({
  blobId,
  ...asFile({ name, type }),
  cid,
  language,
  location,
  // Stalwart reports us-ascii for a text that names no charset.
  charset: headers.some(
    (header) =>
      header.name.toLowerCase() === "content-type" &&
      parameters(header).includes("charset"),
  )
    ? charset
    : null,
  // Stalwart changes the line ends of a text with any other disposition.
  disposition: isText(type) ? "attachment" : disposition,
});

export type Copy = Partial<ReturnType<typeof copyOf>>;

// Base64 makes 8,000,000 bytes of these, and an answer of at most 16 MiB holds them twice.
const mostBytes = 6_000_000;
const mostNewBytes = 200_000;
const mostAttachments = 20;

const typeError = {
  error: "type is one like text/csv, in lower case and not multipart",
};
const newFile = {
  name: z.string().regex(/^[^\x00-\x1f\x7f]{1,255}$/, {
    error: "name has 1 to 255 characters and no line break",
  }),
  type: z
    .string()
    .max(127)
    .regex(/^[a-z0-9][\w!#$&^.+-]*\/[a-z0-9][\w!#$&^.+-]*$/, typeError)
    .refine((type) => !type.startsWith("multipart/"), typeError),
};
const attachmentInput = z.union(
  [
    z.strictObject({ email_id: id, blob_id: id }),
    z.strictObject({ ...newFile, text: z.string().min(1) }),
    z.strictObject({ ...newFile, base64: z.base64().min(1) }),
  ],
  {
    error:
      "An attachment is either email_id and blob_id, or name, type and one of text and base64",
  },
);
type AttachmentInput = z.infer<typeof attachmentInput>;
export const attachmentInputs = z.array(attachmentInput).max(mostAttachments);

export const attachmentsNote = `attachments takes at most ${mostAttachments} entries. An entry is a part of an email of this account (email_id, and blob_id from pim_get_email) or a new file (name, type such as text/csv, and text or base64). New files are at most ${mostNewBytes} bytes together. An attached email (a type such as message/rfc822) becomes a file of the type application/octet-stream whose name ends in .eml, because receivers could not read it otherwise. The size of the parts of other emails counts only against the limit of the mail server, 50 MB for one email by default. Above it, the call fails with INVALID_REQUEST.`;

const bytesOf = (file: { text: string } | { base64: string }) =>
  "text" in file ? Buffer.from(file.text) : Buffer.from(file.base64, "base64");

export const attachmentsRule = (inputs: AttachmentInput[] = []) =>
  inputs.reduce(
    (sum, input) => sum + ("name" in input ? bytesOf(input).length : 0),
    0,
  ) > mostNewBytes
    ? `New files are at most ${mostNewBytes} bytes together`
    : undefined;

export async function attach(
  jmap: Jmap,
  signal: AbortSignal,
  inputs: AttachmentInput[] = [],
): Promise<Copy[]> {
  if (!inputs.length) return [];
  const ids = [
    ...new Set(
      inputs.flatMap((input) => ("email_id" in input ? [input.email_id] : [])),
    ),
  ];
  const files = inputs.flatMap((input, index) =>
    "name" in input
      ? [
          [
            `file${index}`,
            {
              type: input.type,
              data: [{ "data:asBase64": bytesOf(input).toString("base64") }],
            },
          ],
        ]
      : [],
  );
  const reads: Call[] = ids.length
    ? [
        findEmails(ids),
        [
          "Email/get",
          {
            ids,
            properties: ["attachments"],
            bodyProperties: partProperties,
          },
        ],
      ]
    : [];
  const uploads: Call[] = files.length
    ? [["Blob/upload", { create: Object.fromEntries(files) }]]
    : [];
  const answers = await jmap.call(
    ["mail", "blob"],
    [...reads, ...uploads],
    signal,
  );
  if (ids.length && foundEmails(answers[0], ids).failed.length)
    throw new SafeError("NOT_FOUND");
  const list = ids.length ? expect(getList, answers[1]).list : [];
  return inputs.map((input, index) => {
    if ("email_id" in input) {
      const email = entry(list, input.email_id);
      if (!email) throw new SafeError("NOT_FOUND");
      return copyOf(attachmentOf(storedPart, email, input.blob_id));
    }
    return {
      blobId: created(answers.at(-1), `file${index}`),
      ...asFile(input),
      charset: "text" in input && isText(input.type) ? "utf-8" : null,
      disposition: "attachment",
    };
  });
}

const content = z.object({
  "data:asBase64": z.base64(),
  size: z.number().int().nonnegative(),
});

export const getAttachment = tool({
  name: "pim_get_attachment",
  effect: "read",
  description: `Read one attachment of an email, whole. Take email_id and blob_id from pim_get_email. A text/* attachment comes as text, decoded with its charset. Every other one comes as base64, and so does a text that its charset does not fit. An attachment of more than ${mostBytes} bytes is refused with ATTACHMENT_TOO_LARGE and its size in bytes. It is never cut. max_bytes is a lower limit, for a client that cannot take a long result. A long text can be refused with RESULT_TOO_LARGE below that size, when its result would be larger than 16 MiB. A file whose encoding was damaged on the way comes back damaged, and the mail server does not say so. Base64 is a third longer than the file. For a text, size can differ from the one in pim_get_email, which counts the text in UTF-8.`,
  input: {
    email_id: id,
    blob_id: id,
    max_bytes: z.number().int().min(1).max(mostBytes).optional(),
  },
  async run(input, { jmap, signal }) {
    const [real, emails] = await jmap.call(
      ["mail"],
      [
        findEmails([input.email_id]),
        [
          "Email/get",
          { ids: [input.email_id], properties: ["id", "attachments"] },
        ],
      ],
      signal,
    );
    foundEmails(real, [input.email_id]);
    const email = entry(expect(getList, emails).list, input.email_id);
    if (!email) throw new SafeError("NOT_FOUND");
    const { name, type, charset } = attachmentOf(part, email, input.blob_id);
    const most = input.max_bytes ?? mostBytes;
    const [blobs] = await jmap.call(
      ["blob"],
      [
        [
          "Blob/get",
          {
            ids: [input.blob_id],
            properties: ["data:asBase64", "size"],
            length: most,
          },
        ],
      ],
      signal,
    );
    const blob = entry(expect(getList, blobs).list, input.blob_id);
    if (!blob) throw new SafeError("NOT_FOUND");
    const { size, "data:asBase64": base64 } = expect(content, blob);
    if (size > most)
      throw new SafeError("ATTACHMENT_TOO_LARGE", { size, limit: mostBytes });
    const bytes = Buffer.from(base64, "base64");
    if (bytes.length !== size) throw new SafeError("UPSTREAM_CHANGED");
    const text = isText(type) ? decodeText(bytes, charset) : undefined;
    return {
      email_id: input.email_id,
      blob_id: input.blob_id,
      name,
      type,
      charset,
      size,
      ...(text === undefined ? { base64 } : { text }),
    };
  },
});
