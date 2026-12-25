import { z } from "zod";
import { SafeError } from "../errors.ts";
import { asHtml, escaped, markup } from "./text.ts";

const body = z.enum(["text", "html"]);
const edit = z.strictObject({
  old: z.string().min(1).max(100_000),
  new: z.string().max(1_000_000),
  in: body.optional(),
});
type Edit = z.infer<typeof edit>;
export const edits = z.array(edit).min(1).max(50);

export const editsNote =
  "edits changes parts of the text and leaves everything else as it is. Each edit replaces old with new. old must match exactly and occur exactly once, so take in enough words around the change. Without in, an edit changes the text and the HTML version alike, so give plain text without formatting; a line break in new becomes <br> in the HTML. With in, it changes only that body: text, or html, where old and new are raw HTML as pim_get_email shows it with include_html. Use one edit for each body when old has formatting or a line break inside. Edits run in order, each on the result of the one before. When one does not fit, nothing is changed, and EDIT_REFUSED names it.";

interface Bodies {
  text: string;
  html: string | null | undefined;
}

const markupOrEntity = new RegExp(
  `${markup.source}|&(?:#x?[0-9a-f]+|[a-z][a-z0-9]*);`,
  "gi",
);
const isInMarkup = (html: string, position: number) => {
  for (const { 0: token, index } of html.matchAll(markupOrEntity)) {
    if (index > position) return false;
    if (position < index + token.length)
      return token[0] === "<" || index < position;
  }
  return false;
};

/** How often wanted stands in content, also where two of them overlap. */
function countOf(content: string, wanted: string) {
  const next = [0];
  const step = (length: number, character: string) => {
    while (length && wanted[length] !== character) length = next[length - 1]!;
    return wanted[length] === character ? length + 1 : 0;
  };
  for (let i = 1; i < wanted.length; i++)
    next.push(step(next[i - 1]!, wanted[i]!));
  let count = 0;
  let length = 0;
  for (let i = 0; i < content.length; i++) {
    length = step(length, content[i]!);
    if (length < wanted.length) continue;
    count++;
    length = next[length - 1]!;
  }
  return count;
}

export function edited(bodies: Bodies, list: Edit[]): Bodies {
  const now = { ...bodies };
  const present: (keyof Bodies)[] =
    typeof bodies.html === "string" ? ["text", "html"] : ["text"];
  for (const [index, { old, new: next, in: only }] of list.entries())
    for (const name of only ? [only] : present) {
      const isText = name === "html" && !only;
      const content = now[name] ?? "";
      const wanted = isText ? escaped(old) : old;
      const start = content.indexOf(wanted);
      const isOnce = start >= 0 && content.indexOf(wanted, start + 1) === -1;
      if (!isOnce || (isText && isInMarkup(content, start)))
        throw new SafeError("EDIT_REFUSED", {
          edit: index,
          body: name,
          found: isOnce ? 0 : countOf(content, wanted),
        });
      now[name] =
        content.slice(0, start) +
        (isText ? asHtml(next) : next) +
        content.slice(start + wanted.length);
    }
  return now;
}
