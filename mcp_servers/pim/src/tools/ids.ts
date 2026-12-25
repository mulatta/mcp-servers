import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Args, Call } from "../jmap/client.ts";
import type { Outcome } from "./set.ts";
import { expect } from "./schema.ts";

// Stalwart writes an ID with 5 bits per character and finds an object by the lower 32 bits alone.
const readable = /^[a-z0-379]+$/;
const below32Bits = /^(a|[b-z0-379][a-z0-379]{0,5}|[bcd][a-z0-379]{6})$/;

/** Refuses an ID that has more than 32 bits, such as the ID of an email or of an occurrence. */
export function requireShortId(...ids: string[]) {
  if (!ids.every((id) => below32Bits.test(id)))
    throw new SafeError("NOT_FOUND");
}

/** Asks for the real IDs of the emails. Email/get answers with the IDs it was given. */
export const findEmails = (ids: string[]): Call => [
  "Email/query",
  { filter: { id: ids.filter((id) => readable.test(id)) } },
];

export const foundIds = z.object({ ids: z.array(z.string()) });

const confirmed = foundIds.extend({ limit: z.number().optional() });

/** Which of `ids` the answer to `findEmails` confirms. NOT_FOUND when it confirms none. */
export function foundEmails(answer: Args | undefined, ids: string[]) {
  const page = expect(confirmed, answer);
  // An answer cut at the server's limit does not tell which IDs are missing.
  if (page.limit !== undefined && page.ids.length >= page.limit)
    throw new SafeError("UPSTREAM_CHANGED");
  const real = new Set(page.ids);
  const found = ids.filter((id) => real.has(id));
  if (!found.length) throw new SafeError("NOT_FOUND");
  const failed: Outcome["failed"] = ids
    .filter((id) => !real.has(id))
    .map((id) => ({ id, code: "NOT_FOUND" }));
  return { found, failed };
}
