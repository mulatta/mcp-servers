import { z } from "zod";
import { tool, type ToolContext } from "./define.ts";
import { requireShortId } from "./ids.ts";
import { changesSomething, id, shorterThan } from "./schema.ts";
import { created, single } from "./set.ts";

const capability = { Calendar: "calendars", AddressBook: "contacts" } as const;
type Collection = keyof typeof capability;
type Fields = { name?: string | undefined; color?: string | null | undefined };

const name = shorterThan(256).min(1);
const color = z.string().regex(/^#[0-9A-Fa-f]{6}$/, "must be #RRGGBB");
const colorNote =
  "color is #RRGGBB. Webmail over JMAP shows it, while a phone that syncs over CalDAV keeps a colour of its own.";

async function create(
  type: Collection,
  fields: Fields,
  { jmap, signal, attempt }: ToolContext,
) {
  const [result] = await jmap.call(
    [capability[type]],
    [[`${type}/set`, { create: { new: fields } }]],
    signal,
    { attempt },
  );
  return created(result, "new");
}

async function update(
  type: Collection,
  collectionId: string,
  fields: Fields,
  { jmap, signal, attempt }: ToolContext,
) {
  requireShortId(collectionId);
  const [result] = await jmap.call(
    [capability[type]],
    [[`${type}/set`, { update: { [collectionId]: fields } }]],
    signal,
    { attempt },
  );
  single(result, "updated", collectionId);
}

export const createCalendar = tool({
  name: "pim_create_calendar",
  effect: "change",
  description: `Create a calendar in the account. ${colorNote} Not idempotent: on WRITE_OUTCOME_UNKNOWN, list calendars before retrying.`,
  input: { name, color: color.optional() },
  run: async (input, context) => ({
    calendar_id: await create("Calendar", input, context),
  }),
});

export const updateCalendar = tool({
  name: "pim_update_calendar",
  effect: "change",
  description: `Rename a calendar of the account or change its colour. Its events and its ID stay. ${colorNote} null removes the colour. Pass only an ID from pim_list_calendars: a calendar that another person shares is not listed and not changed.`,
  input: {
    calendar_id: id,
    name: name.optional(),
    color: color.nullable().optional(),
  },
  check: changesSomething("calendar_id"),
  idempotent: true,
  async run({ calendar_id, ...fields }, context) {
    await update("Calendar", calendar_id, fields, context);
    return { calendar_id };
  },
});

export const createAddressBook = tool({
  name: "pim_create_address_book",
  effect: "change",
  description:
    "Create an address book in the account. While no client has chosen a default, the mail server shows a single address book as the default and none once there are two. Not idempotent: on WRITE_OUTCOME_UNKNOWN, list address books before retrying.",
  input: { name },
  run: async (input, context) => ({
    address_book_id: await create("AddressBook", input, context),
  }),
});

export const updateAddressBook = tool({
  name: "pim_update_address_book",
  effect: "change",
  description:
    "Rename an address book of the account. Its contacts and its ID stay. Pass only an ID from pim_list_address_books: an address book that another person shares is not listed and not changed.",
  input: { address_book_id: id, name },
  idempotent: true,
  async run({ address_book_id, ...fields }, context) {
    await update("AddressBook", address_book_id, fields, context);
    return { address_book_id };
  },
});
