import { z } from "zod";
import { SafeError } from "../errors.ts";

/** JMAP Id (RFC 8620 1.2). */
export const id = z.string().regex(/^[A-Za-z0-9_-]{1,255}$/);

export const shorterThan = (bytes: number) =>
  z
    .string()
    .max(bytes - 1)
    .refine((value) => Buffer.byteLength(value) < bytes, {
      error: `must be shorter than ${bytes} bytes in UTF-8`,
    });

/** Parses a server answer, treating any other shape as an upstream change. */
export function expect<T extends z.ZodType>(
  schema: T,
  value: unknown,
): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new SafeError("UPSTREAM_CHANGED");
  return parsed.data;
}

export const changesSomething = (target?: string) => (input: object) =>
  Object.entries(input).some(
    ([key, value]) => key !== target && value !== undefined,
  )
    ? undefined
    : "Give at least one field to change";

/** RFC 3339 date-time with any offset, sent as a JMAP UTCDate. */
export const utcDate = z.iso
  .datetime({ offset: true })
  .transform((value) => new Date(value).toISOString().replace(".000Z", "Z"));

export const sortOrder = z.enum(["asc", "desc"]).default("desc");

/** The `list` of a /get answer; entries are parsed by the caller. */
export const getList = z.object({
  list: z.array(z.looseObject({ id: z.string() })),
  notFound: z.array(z.string()).nullable().optional(),
});

export const stateList = getList.extend({ state: z.string() });

/** Entry of a /get list with the given ID, or undefined. */
export const entry = <T extends { id: string }>(list: T[], wanted: string) =>
  list.find((item) => item.id === wanted);

/** Keys of a JMAP boolean map whose value is true, such as mailboxIds. */
export const trueKeys = (map: Record<string, boolean> | null | undefined) =>
  Object.keys(map ?? {}).filter((key) => map![key]);

export const header = z.object({ name: z.string(), value: z.string() });
export type Header = z.infer<typeof header>;

export const queryPage = z.object({
  ids: z.array(z.string()),
  position: z.number().int().nonnegative(),
  total: z.number().int().nonnegative().optional(),
});
