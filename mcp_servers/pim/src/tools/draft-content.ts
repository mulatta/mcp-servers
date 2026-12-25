import { z } from "zod";
import { SafeError } from "../errors.ts";
import {
  copyOf,
  isEmail,
  isText,
  parameters,
  storedPart,
} from "./attachments.ts";
import { bodyValue, isUndecoded, textOf } from "./mail.ts";
import { expect, header, type Header } from "./schema.ts";

const bodyPart = storedPart.extend({
  partId: z.string().nullable(),
  type: z.string().nullable(),
  get subParts(): z.ZodOptional<z.ZodArray<typeof bodyPart>> {
    return z.array(bodyPart).optional();
  },
});
type BodyPart = z.infer<typeof bodyPart>;
const groups = z.array(z.object({ name: z.string().nullable() })).nullish();
const draft = z.object({
  headers: z.array(header),
  bodyStructure: bodyPart,
  bodyValues: z.record(z.string(), bodyValue),
  "header:From:asGroupedAddresses": groups,
  "header:To:asGroupedAddresses": groups,
  "header:Cc:asGroupedAddresses": groups,
  "header:Bcc:asGroupedAddresses": groups,
});

export const contentProperties = Object.keys(draft.shape);
export const draftPartProperties = Object.keys(bodyPart.shape);
export const headersOf = (email: unknown) =>
  expect(draft.pick({ headers: true }), email).headers;

const replaceableHeaders = [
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
];
const bodyHeaders = ["content-type", "content-transfer-encoding"];
const attachmentHeaders = [
  ...bodyHeaders,
  "content-disposition",
  "content-id",
  "content-language",
  "content-location",
];
type Parameters = Record<string, string[]>;
const attachmentParameters: Parameters = {
  "content-type": ["charset"],
  "content-disposition": ["filename"],
};
// Without a disposition, Stalwart writes the name into the type.
const bareParameters: Parameters = { "content-type": ["charset", "name"] };
const textParameters: Parameters = {
  "content-type": ["charset", "format", "delsp"],
};
const htmlParameters: Parameters = { "content-type": ["charset"] };

const only = (known: string[], names: string[]) =>
  names.every((name) => known.includes(name)) &&
  new Set(names).size === names.length;
// Stalwart shows bytes that it cannot decode as U+FFFD, so they cannot be written again.
const hasOnly = (known: string[], headers: Header[]) =>
  only(
    known,
    headers.map(({ name }) => name.toLowerCase()),
  ) && !headers.some(({ value }) => value.includes("\uFFFD"));
const hasOnlyParameters = (known: Parameters, headers: Header[]) =>
  headers.every((header) => {
    const names = known[header.name.toLowerCase()];
    return !names || only(names, parameters(header));
  });

const isCopied = (part: BodyPart): part is BodyPart & { type: string } =>
  part.type !== null &&
  !part.type.startsWith("multipart/") &&
  (!isText(part.type) || part.disposition === "attachment") &&
  !part.name?.includes("\uFFFD") &&
  hasOnly(attachmentHeaders, part.headers) &&
  hasOnlyParameters(
    part.disposition ? attachmentParameters : bareParameters,
    part.headers,
  );

export function contentOf(email: unknown, keepsTo: boolean) {
  const {
    headers,
    bodyStructure: root,
    bodyValues,
    "header:To:asGroupedAddresses": to,
    ...others
  } = expect(draft, email);
  const lists = [...Object.values(others), ...(keepsTo ? [to] : [])];
  const [body, ...files] =
    root.type === "multipart/mixed" ? (root.subParts ?? []) : [root];
  const [text, html, ...more] =
    body?.type === "multipart/alternative" ? (body.subParts ?? []) : [body];
  const isBody = (
    part: BodyPart | undefined,
    type: string,
    known: Parameters,
  ) =>
    part?.type === type &&
    part.name === null &&
    hasOnlyParameters(known, part.headers);
  const inner = [body, text, html].filter((part) => part && part !== root);
  if (
    !isBody(text, "text/plain", textParameters) ||
    !(html === undefined || isBody(html, "text/html", htmlParameters)) ||
    more.length ||
    !inner.every((part) => hasOnly(bodyHeaders, part!.headers)) ||
    !files.every((file) => isEmail(file.type ?? "") || isCopied(file)) ||
    !hasOnly(replaceableHeaders, headers) ||
    // The addresses that Stalwart shows do not name their group.
    lists.some((list) => list?.some(({ name }) => name !== null))
  )
    throw new SafeError("DRAFT_CONTENT_REFUSED");
  const valueOf = (part: BodyPart) => {
    const body = bodyValues[part.partId ?? ""];
    if (!body || body.isTruncated || isUndecoded(part, body))
      throw new SafeError("DRAFT_CONTENT_REFUSED");
    return body.value;
  };
  return {
    hasHtml: html !== undefined,
    text: () => textOf(text!, valueOf(text!)),
    html: () => html && valueOf(html),
    attachments: files.some(({ type }) => isEmail(type ?? ""))
      ? undefined
      : files.filter(isCopied).map(copyOf),
  };
}
