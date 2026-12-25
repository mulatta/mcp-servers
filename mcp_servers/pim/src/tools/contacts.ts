import { z } from "zod";
import type { Jmap } from "../jmap/client.ts";
import {
  birthdaysOf,
  bornAt,
  card,
  type Card,
  cardsWhere,
  displayName,
  loadCard,
  texts,
} from "./contact-card.ts";
import { decodeCursor, nextCursor } from "./cursor.ts";
import { tool } from "./define.ts";
import { requireShortId } from "./ids.ts";
import {
  entry,
  expect,
  getList,
  id,
  queryPage,
  sortOrder,
  trueKeys,
} from "./schema.ts";
import { inReadState } from "./set.ts";

const addressBook = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  isDefault: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

export const listAddressBooks = tool({
  name: "pim_list_address_books",
  effect: "read",
  description:
    "List the account's address books with their IDs and which one is the default.",
  input: {},
  async run(_input, { jmap, signal }) {
    const [result] = await jmap.call(
      ["contacts"],
      [
        [
          "AddressBook/get",
          {
            ids: null,
            properties: ["name", "description", "isDefault", "sortOrder"],
          },
        ],
      ],
      signal,
    );
    return {
      items: expect(z.object({ list: z.array(addressBook) }), result)
        .list.toSorted((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
        .map((book) => ({
          address_book_id: book.id,
          name: book.name,
          description: book.description ?? null,
          is_default: book.isDefault ?? false,
        })),
    };
  },
});

const cardProperties = [
  "addressBookIds",
  "kind",
  "name",
  "emails",
  "phones",
  "organizations",
];

function summarizeCard(contact: Card) {
  return {
    contact_id: contact.id,
    address_book_ids: trueKeys(contact.addressBookIds),
    kind: contact.kind ?? null,
    name: displayName(contact.name),
    emails: texts("emails", contact.emails),
    phones: texts("phones", contact.phones),
    organizations: texts("organizations", contact.organizations),
  };
}

// On PostgreSQL, Stalwart 0.15 returns no contact for a sort without a filter.
const everyContact = {
  operator: "NOT",
  conditions: [{ createdBefore: "1970-01-01T00:00:00Z" }],
};

export const searchContacts = tool({
  name: "pim_search_contacts",
  effect: "read",
  description:
    "Search contacts, newest created first. sort takes created (when the contact was added to this account) or updated, and order takes desc (default) or asc. text matches whole words in names, nicknames, organizations, emails, phones, addresses and notes; email and name narrow further. kind group lists only group cards, which text and name can miss. Returns names, emails, phones and organizations; read a whole card with pim_get_contact.",
  input: {
    address_book_id: id.optional(),
    text: z.string().min(1).max(500).optional(),
    email: z.string().min(1).max(500).optional(),
    name: z.string().min(1).max(500).optional(),
    kind: z.literal("group").optional(),
    sort: z.enum(["created", "updated"]).default("created"),
    order: sortOrder,
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
  },
  async run(input, { jmap, signal }) {
    const position = decodeCursor("pim_search_contacts", input);
    const conditions: Record<string, unknown>[] = [];
    if (input.address_book_id) {
      requireShortId(input.address_book_id);
      conditions.push({ inAddressBook: input.address_book_id });
    }
    for (const key of ["text", "email", "name"] as const)
      if (input[key]) conditions.push({ [key]: input[key] });
    // Stalwart 0.15 indexes the kind in upper case and compares it as it is.
    if (input.kind) conditions.push({ kind: input.kind.toUpperCase() });
    const [query, get] = await jmap.call(
      ["contacts"],
      [
        [
          "ContactCard/query",
          {
            filter: conditions.length
              ? { operator: "AND", conditions }
              : everyContact,
            sort: [
              { property: input.sort, isAscending: input.order === "asc" },
            ],
            position,
            limit: input.limit,
            calculateTotal: true,
          },
        ],
        [
          "ContactCard/get",
          {
            "#ids": { resultOf: "c0", name: "ContactCard/query", path: "/ids" },
            properties: cardProperties,
          },
        ],
      ],
      signal,
    );
    const page = expect(queryPage, query);
    const { list } = expect(getList, get);
    return {
      items: page.ids.flatMap((contactId) => {
        const found = entry(list, contactId);
        return found ? [summarizeCard(expect(card, found))] : [];
      }),
      total: page.total ?? null,
      next_cursor: nextCursor(
        "pim_search_contacts",
        input,
        page.position,
        page.ids.length,
        page.total,
      ),
    };
  },
});

const membersPerRequest = 100;

async function findMembers(jmap: Jmap, signal: AbortSignal, uids: string[]) {
  const found: Awaited<ReturnType<typeof cardsWhere>> = [];
  for (let at = 0; at < uids.length; at += membersPerRequest) {
    const conditions = uids
      .slice(at, at + membersPerRequest)
      .map((uid) => ({ uid }));
    found.push(
      ...(await cardsWhere(jmap, signal, { operator: "OR", conditions })),
    );
  }
  return uids.map((uid) => {
    const cards = found.filter((one) => one.uid === uid);
    const names = cards.map(({ name }) => displayName(name));
    return {
      uid,
      contact_ids: cards.map((one) => one.id),
      names: [...new Set(names.filter((name) => name !== null))],
    };
  });
}

export const getContact = tool({
  name: "pim_get_contact",
  effect: "read",
  description:
    "Read one contact by ID: the summary fields, titles, notes, addresses, birthday, and the whole JSContact card (RFC 9553) as `card`, which also holds the types (contexts, features) and labels of emails and phones. pim_update_contact names an entry by its value in emails, phones, organizations, titles, notes or addresses here. birthday is YYYY-MM-DD, or --MM-DD without a year; the year 1604 on a card from an iPhone means that no year is known. born_at is set instead when the card holds a moment of birth: it is in UTC, so the day at the place of birth can be the one before or after; ask the person before you name a birthday. birthday_other_calendar is set instead when the date is in a calendar other than the Gregorian one, such as the lunar date of { calendar: 'chinese', date: '1970-05-06' }; it is not that day of the Gregorian year, so do not use it as one. A group (kind group) has members with their uid, the contact_ids of every contact with that uid, and the different names on those. Several contact_ids are copies in different address books that can differ: read each before you use an email or phone, and do not pick one for the person. contact_ids is empty when no contact has the uid, and a contact created a moment ago can still be missing from it.",
  input: { contact_id: id },
  async run(input, { jmap, signal, attempt }) {
    const { vCard: _raw, ...contact } = await loadCard(
      jmap,
      signal,
      input.contact_id,
    );
    return {
      ...summarizeCard(contact),
      titles: texts("titles", contact.titles),
      notes: texts("notes", contact.notes),
      addresses: texts("addresses", contact.addresses),
      ...birthdaysOf(contact),
      born_at: bornAt(contact),
      ...(contact.kind === "group"
        ? {
            members: await inReadState(attempt, () =>
              findMembers(jmap, signal, trueKeys(contact.members)),
            ),
          }
        : {}),
      card: contact,
    };
  },
});
