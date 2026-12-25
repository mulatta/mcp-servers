const entities: Record<string, string> = {
  nbsp: " ",
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
};

function descriptionOf(picture: string) {
  const alt = /\salt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(picture);
  const text = (alt?.[1] ?? alt?.[2] ?? alt?.[3] ?? "").trim();
  return text && `[${text}]`;
}

const hidden =
  /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|title)\b[^<>]*>[\s\S]*?(?:<\/\1\b[^<>]*>|$)/gi;
const blockTag =
  /(<\/?(?:address|article|aside|blockquote|body|caption|center|d[dlt]|details|dialog|dir|div|fieldset|figcaption|figure|footer|form|h[1-6]|header|hr|legend|li|main|menu|nav|[ou]l|option|p|pre|section|summary|t[dhr]|table|tbody|tfoot|thead)\b[^<>]*>)/i;

export const withoutEntities = (html: string) =>
  html.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (match, name: string) => {
    if (name[0] === "#") {
      const code =
        name[1] === "x" || name[1] === "X"
          ? Number.parseInt(name.slice(2), 16)
          : Number.parseInt(name.slice(1), 10);
      return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : match;
    }
    return entities[name.toLowerCase()] ?? match;
  });

const inlineText = (html: string) =>
  withoutEntities(
    html
      .replace(/<img\b[^<>]*>/gi, descriptionOf)
      .replace(/<br\b[^<>]*>/gi, "\n")
      .replace(/<[^<>]*>/g, ""),
  )
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const widestCell = 100;
/** The columns that a cell takes. */
function widthOf(cell: string) {
  const [, span] = /\scolspan\s*=\s*["']?(\d+)/i.exec(cell) ?? [];
  return Math.min(Number(span) || 1, widestCell);
}

interface Row {
  /** The column of the last cell. */
  start: number;
  width: number;
  /** The tabs in the text of this row. */
  tabs: number;
  /** The columns of the widest row of the table so far. */
  widest: number;
}
const emptyRow: Row = { start: 0, width: 0, tabs: 0, widest: 0 };

/** The row around a table: the cell that holds it is at least as wide. */
function around(table: Row, row = emptyRow): Row {
  if (!row.width) return row;
  const width = Math.max(row.width, Math.min(table.widest, widestCell));
  return {
    start: row.start,
    width,
    tabs: row.tabs + table.tabs,
    widest: Math.max(row.widest, row.start + width),
  };
}

/**
 * Plain text from an HTML body, for reading only. Comments and the elements
 * that are never shown are dropped. The text of each block has lines of its
 * own. A tab ends each column before a cell, also an empty one or one of a
 * wider cell, so the columns stay in their places. A cell is at least as wide
 * as the table in it. A picture becomes its description in brackets. Other
 * tags are removed and common entities decoded.
 */
export function htmlToText(html: string) {
  let text = "";
  let lineEnded = false;
  let hasText = false;
  let row = emptyRow;
  const outer: Row[] = [];
  for (const [index, piece] of html
    .replace(hidden, "")
    .split(blockTag)
    .entries()) {
    if (index % 2 === 0) {
      const inline = inlineText(piece);
      if (!inline) continue;
      text += lineEnded ? `\n${inline}` : inline;
      lineEnded = false;
      hasText = true;
      continue;
    }
    const tag = /^<\/?\w+/.exec(piece)![0].toLowerCase();
    if (tag === "<td" || tag === "<th") {
      const start = row.start + row.width;
      if (row.width) text += "\t".repeat(Math.max(0, start - row.tabs));
      else if (lineEnded || hasText) text += "\n";
      lineEnded = hasText = false;
      const width = widthOf(piece);
      const widest = Math.max(row.widest, start + width);
      row = { start, width, tabs: start, widest };
      continue;
    }
    lineEnded ||= hasText || (/tr$/.test(tag) && row.width > 0);
    if (tag === "<tr") row = { ...emptyRow, widest: row.widest };
    if (tag === "<table") {
      outer.push(row);
      row = emptyRow;
    }
    if (tag === "</table") row = around(row, outer.pop());
  }
  return text
    .replace(/(?<![ \t])[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .replace(/^\n+/, "")
    .trimEnd();
}

/** A text without the line breaks that its sender added to a paragraph. */
export function unwrapped(text: string, contentType: string) {
  if (!/;\s*format\s*=\s*"?flowed\b/i.test(contentType)) return text;
  // RFC 3676: a space ends a line that goes on in the next one, and with delsp=yes it is not part of the text.
  const between = /;\s*delsp\s*=\s*"?yes\b/i.test(contentType) ? "" : " ";
  return text
    .replace(/(?<=^(>*)(?!>| ?-- $).*) \r?\n\1(?!>) ?/gm, between)
    .replace(/^ /gm, "");
}

export const escaped = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
export const asHtml = (text: string) => escaped(text).replace(/\r?\n/g, "<br>");

/** Everything in HTML that is not shown as text: comments, hidden elements and tags. */
export const markup =
  /<!--(?:-?>|[\s\S]*?(?:--!?>|$))|<(script|style|title)\b[^<>]*>[\s\S]*?(?:<\/\1\b[^<>]*>|$)|<[a-z/!?](?:"[^"]*(?:"|$)|'[^']*(?:'|$)|[^"'>]+)*(?:>|$)/gi;

function encodingOf(bytes: Uint8Array, charset: string | null) {
  switch (charset?.toLowerCase()) {
    // Stalwart reports us-ascii for a text that names no charset.
    case undefined:
    case "us-ascii":
      return "utf-8";
    case "utf-16":
      if (bytes[0] === 0xfe && bytes[1] === 0xff) return "utf-16be";
      if (bytes[0] === 0xff && bytes[1] === 0xfe) return "utf-16le";
      return undefined;
    default:
      return charset!;
  }
}

export function decodeText(bytes: Uint8Array, charset: string | null) {
  const encoding = encodingOf(bytes, charset);
  if (encoding === undefined) return undefined;
  try {
    return new TextDecoder(encoding, { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
