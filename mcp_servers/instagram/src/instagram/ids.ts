import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { SafeError } from "../errors.ts";

const digits = /^[0-9]{1,25}$/;

export const accountId = z.string().regex(digits);

export const mediaId = z.string().regex(digits).brand<"MediaId">();
export type MediaId = z.output<typeof mediaId>;

export const collectionId = z.string().regex(digits).brand<"CollectionId">();
export type CollectionId = z.output<typeof collectionId>;

const savedScope = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("all") }),
  z.strictObject({ kind: z.literal("uncategorized") }),
  z.strictObject({
    kind: z.literal("collection"),
    collection_id: collectionId,
  }),
]);
export type SavedScope = z.output<typeof savedScope>;

const position = z.strictObject({
  scope: savedScope,
  max_id: z.string().min(1),
});

export function encodeCursor(scope: SavedScope, maxId: string): string {
  return Buffer.from(JSON.stringify({ scope, max_id: maxId })).toString(
    "base64url",
  );
}

export function decodeCursor(cursor: string, scope: SavedScope): string {
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(cursor, "base64url").toString());
  } catch {
    throw new SafeError("CURSOR_INVALID");
  }
  const parsed = position.safeParse(decoded);
  if (!parsed.success || !isDeepStrictEqual(parsed.data.scope, scope))
    throw new SafeError("CURSOR_INVALID");
  return parsed.data.max_id;
}
