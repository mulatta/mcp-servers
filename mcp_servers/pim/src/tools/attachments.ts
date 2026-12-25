import { z } from "zod";
import { SafeError } from "../errors.ts";
import { tool } from "./define.ts";
import { findEmails, foundEmails } from "./ids.ts";
import { entry, expect, getList, id } from "./schema.ts";
import { decodeText } from "./text.ts";

export const attachments = z.array(
  z.object({
    blobId: z.string().nullable(),
    name: z.string().nullable(),
    type: z.string(),
    charset: z.string().nullable(),
    size: z.number().int().nonnegative(),
  }),
);
const holder = z.object({ attachments });

export function attachmentOf(email: unknown, blobId: string) {
  const found = expect(holder, email).attachments.find(
    (part) => part.blobId === blobId,
  );
  if (!found) throw new SafeError("NOT_AN_ATTACHMENT");
  return found;
}

// Base64 makes 8,000,000 bytes of these, and an answer of at most 16 MiB holds them twice.
const mostBytes = 6_000_000;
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
    const { name, type, charset } = attachmentOf(email, input.blob_id);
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
    const text = /^text\//i.test(type) ? decodeText(bytes, charset) : undefined;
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
