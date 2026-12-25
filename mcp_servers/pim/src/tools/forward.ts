import { z } from "zod";
import { SafeError } from "../errors.ts";
import { copyOf, storedPart, type Copy } from "./attachments.ts";
import {
  correspondentProperties,
  correspondentsOf,
  type Person,
} from "./everybody.ts";
import { bodyOf, bodyValue, isUndecoded } from "./mail.ts";
import { expect } from "./schema.ts";
import { asHtml, escaped, markup, withoutEntities } from "./text.ts";

const bodyPart = storedPart.extend({ partId: z.string().nullable() });

const forwarded = z.object({
  subject: z.string().nullish(),
  messageId: z.array(z.string()).nullish(),
  sentAt: z.string().nullish(),
  receivedAt: z.string(),
  attachments: z.array(storedPart),
  textBody: z.array(bodyPart),
  htmlBody: z.array(bodyPart),
  bodyValues: z.record(z.string(), bodyValue),
});
type Forwarded = z.infer<typeof forwarded>;
export const forwardProperties = [
  ...correspondentProperties,
  ...Object.keys(forwarded.shape),
];

const shown = (people: Person[]) =>
  people
    .map(({ name, email }) => (name ? `${name} <${email}>` : email))
    .join(", ");

const preformatted = (text: string) =>
  `<pre style="white-space: pre-wrap; font-family: inherit">${escaped(text)}</pre>`;

/** An HTML document as a part of another one. What describes a whole document goes, and the container gets the attributes of the body. */
function embedded(page: string) {
  let attributes = "";
  const content = page.replace(markup, (token) => {
    const [, name, more = ""] =
      /^<(\/?(?:html|head|body)|!doctype|meta|title)(?=[\s/>])([^]*)>$/i.exec(
        token,
      ) ?? [];
    if (!name) return token;
    if (name.toLowerCase() === "body") attributes ||= more;
    return "";
  });
  const container = `<div${attributes}>${content}</div>`;
  const colours = [
    ["background-color", /\sbgcolor\s*=\s*["']?(#?\w+)/i],
    ["color", /\stext\s*=\s*["']?(#?\w+)/i],
  ] as const;
  const style = colours.flatMap(([property, attribute]) => {
    const value = attribute.exec(attributes)?.[1];
    return value ? [`${property}: ${value}`] : [];
  });
  // These two attributes work on a body only.
  return style.length
    ? `<div style="${style.join("; ")}">${container}</div>`
    : container;
}

/** The content IDs that the HTML shows. In a URL, they can be percent-encoded (RFC 2392), and in a srcset a comma ends one. */
const shownIds = (pages: string[]) =>
  new Set(
    pages
      .flatMap((page) => page.match(markup) ?? [])
      .flatMap((token) => [
        ...withoutEntities(token).matchAll(/\bcid:([^"'\s<>)]+)/gi),
      ])
      .flatMap(([, id]) => [id!, id!.replace(/,$/, "")])
      .flatMap((id) => {
        try {
          return [id, decodeURIComponent(id)];
        } catch {
          return [id];
        }
      }),
  );

/** The parts of the body that Stalwart could not read, as files with their stored bytes. */
function undecodedFiles({
  textBody,
  htmlBody,
  bodyValues,
  attachments,
}: Forwarded): Copy[] {
  const listed = new Set(attachments.map(({ blobId }) => blobId));
  return [...textBody, ...htmlBody]
    .filter((part) => {
      const body = bodyValues[part.partId ?? ""];
      if (!body || !isUndecoded(part, body) || listed.has(part.blobId))
        return false;
      listed.add(part.blobId);
      return true;
    })
    .map((part, index) => ({
      ...copyOf(part),
      name:
        part.name ??
        `original${index ? `-${index + 1}` : ""}.${part.type === "text/html" ? "html" : "txt"}`,
      cid: null,
      disposition: "attachment",
    }));
}

export function forwardOf(
  email: unknown,
  message: {
    subject?: string | undefined;
    text_body: string;
    html_body?: string | undefined;
  },
) {
  const original = expect(forwarded, email);
  const { subject, messageId, sentAt, receivedAt, attachments } = original;
  const { from, to, cc } = correspondentsOf(email);
  const { text, pages, truncated } = bodyOf(email);
  if (truncated) throw new SafeError("UPSTREAM_CHANGED");
  const header = [
    "---------- Forwarded message ----------",
    `From: ${shown(from)}`,
    `Date: ${(sentAt ?? receivedAt).replace("T", " ")}`,
    `Subject: ${subject ?? ""}`,
    ...(to.length ? [`To: ${shown(to)}`] : []),
    ...(cc.length ? [`Cc: ${shown(cc)}`] : []),
  ].join("\n");
  const quote = `${header}\n\n${text}`;
  const own =
    message.html_body ??
    (message.text_body && `<div>${asHtml(message.text_body)}</div>`);
  const quoted = pages.some(({ isHtml }) => isHtml)
    ? [
        `<div>${asHtml(header)}</div>`,
        ...pages.map(({ value, isHtml }) =>
          isHtml ? embedded(value) : preformatted(value),
        ),
      ]
    : message.html_body
      ? [preformatted(quote)]
      : [];
  const inPlace = shownIds(
    pages.flatMap(({ value, isHtml }) => (isHtml ? [value] : [])),
  );
  const parent = messageId?.[0];
  return {
    message: {
      subject:
        message.subject ??
        (/^fwd?:/i.test(subject ?? "")
          ? subject!
          : `Fwd: ${subject ?? ""}`.trimEnd()),
      ...(parent ? { references: [parent] } : {}),
      text_body: [message.text_body, quote].filter(Boolean).join("\n\n"),
      ...(quoted.length
        ? { html_body: [own, ...quoted].filter(Boolean).join("<br>") }
        : {}),
    },
    attachments: [
      ...undecodedFiles(original),
      ...attachments.map((part): Copy =>
        part.cid && inPlace.has(part.cid)
          ? copyOf(part)
          : // Bulwark hides an inline picture with a content ID, even when no HTML shows it.
            { ...copyOf(part), cid: null, disposition: "attachment" },
      ),
    ],
  };
}
