import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Jmap } from "../jmap/client.ts";
import {
  cardPatch,
  cardsWhere,
  contextTypes,
  edited,
  featureTypes,
  hasName,
  listFields,
  loadCard,
  nameWith,
  pointer,
  refuseRepeated,
  withBirthday,
  type Address,
  type Edit,
} from "./contact-card.ts";
import { tool } from "./define.ts";
import { requireShortId } from "./ids.ts";
import {
  changesSomething,
  entry,
  expect,
  getList,
  id,
  trueKeys,
} from "./schema.ts";
import { created, inReadState, single } from "./set.ts";

const part = z.string().min(1).max(500);
const line = z.string().min(1).max(1000);
const note = z.string().min(1).max(100_000);
const email = z.email().max(320);
const phone = z.string().min(1).max(100);
const address = z
  .strictObject({
    street: line.optional(),
    locality: line.optional(),
    region: line.optional(),
    postcode: line.optional(),
    country: line.optional(),
  })
  .refine(
    (parts) => Object.values(parts).some(Boolean),
    "Give at least one part of the address",
  );
const contexts = z.array(z.enum(contextTypes)).max(2);
const phoneTypes = z.array(z.enum([...contextTypes, ...featureTypes])).max(10);
const birthday = z.iso.date();

const entryOf = <Value extends z.ZodType<string | Address>>(value: Value) => ({
  replaces: z.string().min(1).max(100_000).optional(),
  value: value.nullable().optional(),
});
function editRule({ replaces, value, ...others }: Edit) {
  const more = Object.keys(others).length > 0;
  if (replaces === undefined && !value)
    return "Give value to add an entry, or replaces to name the one to change";
  if (value === undefined && !more)
    return "Give what changes in the entry, or value null to remove it";
  return value === null && more
    ? "Leave types and label out when value is null"
    : undefined;
}
const editsOf = <Schema extends z.ZodType<Edit>>(edit: Schema) =>
  z
    .array(
      edit.superRefine((input, context) => {
        const message = editRule(input);
        if (message) context.addIssue({ code: "custom", message });
      }),
    )
    .min(1)
    .max(20)
    .optional();

const nameNote =
  "Name search finds the words of given_name, middle_name and surname; a contact with only a display name is found by its emails, organization and other fields.";
const typesNote =
  "types are private (home) and work, for phones also mobile, voice, text, video, main-number, textphone, fax and pager; label is a free text.";

const newCard = (kind: "individual" | "group", addressBookId: string) => ({
  "@type": "Card",
  version: "1.0",
  uid: `urn:uuid:${crypto.randomUUID()}`,
  kind,
  addressBookIds: { [addressBookId]: true },
});

export const createContact = tool({
  name: "pim_create_contact",
  effect: "change",
  description: `Create a contact card in an address book with a name (display name and/or given_name, middle_name and surname) and optional emails, phones, organization, title, note, addresses and birthday (YYYY-MM-DD). ${typesNote} ${nameNote} Not idempotent: on WRITE_OUTCOME_UNKNOWN, search contacts before retrying.`,
  input: {
    address_book_id: id,
    name: line.optional(),
    given_name: part.optional(),
    middle_name: part.optional(),
    surname: part.optional(),
    emails: z
      .array(
        z.strictObject({
          value: email,
          types: contexts.optional(),
          label: part.optional(),
        }),
      )
      .max(20)
      .default([]),
    phones: z
      .array(
        z.strictObject({
          value: phone,
          types: phoneTypes.optional(),
          label: part.optional(),
        }),
      )
      .max(20)
      .default([]),
    addresses: z
      .array(z.strictObject({ value: address, types: contexts.optional() }))
      .max(20)
      .default([]),
    organization: line.optional(),
    title: line.optional(),
    note: note.optional(),
    birthday: birthday.optional(),
  },
  check: (input) =>
    hasName(input)
      ? undefined
      : "Give name, given_name, middle_name or surname",
  async run(input, { jmap, signal, attempt }) {
    requireShortId(input.address_book_id);
    const empty = { id: "" };
    const one = (value: string | undefined) =>
      value === undefined ? [] : [{ value }];
    const shell = newCard("individual", input.address_book_id);
    const card = {
      ...shell,
      name: nameWith(undefined, input),
      ...cardPatch(empty, {
        emails: edited("emails", {}, input.emails),
        phones: edited("phones", {}, input.phones),
        addresses: edited("addresses", {}, input.addresses),
        organizations: edited("organizations", {}, one(input.organization)),
        titles: edited("titles", {}, one(input.title)),
        notes: edited("notes", {}, one(input.note)),
        ...(input.birthday
          ? { anniversaries: withBirthday(empty, input.birthday) }
          : {}),
      }),
    };
    const [result] = await jmap.call(
      ["contacts"],
      [["ContactCard/set", { create: { new: card } }]],
      signal,
      { attempt },
    );
    return { contact_id: created(result, "new"), uid: shell.uid };
  },
});

export const updateContact = tool({
  name: "pim_update_contact",
  effect: "change",
  description: `Change a contact; whatever the call does not name stays as it is, except the offset of born_at. emails, phones, organizations, titles, notes and addresses take a list of changes: { value } adds an entry, { replaces, value } changes the one whose current value is replaces, and { replaces, value: null } removes it. replaces is the exact value that pim_get_contact shows, and any other entry stays (CONTACT_ENTRY_REFUSED when it names none or several, or when the new value is already there). A changed entry keeps its types and label unless the call gives them, and an organization keeps its departments. A new address replaces every part of the old one, with its map position and time zone. To move a value to another field, such as an email address from notes to emails, remove it in one call and add it in the next; after a single call, searches do not find the contact by the value in its new field. ${typesNote} types replaces those of this list and keeps any other; label null removes the label. given_name, middle_name and surname each replace that whole part of the name and keep the others, and null removes it. The display name follows them when it is just the parts in that order; otherwise give name too (CONTACT_NAME_REFUSED). name alone changes only the display name, not the parts that phones show and search finds. How the name sorts or sounds (sortAs, phonetic) stays. birthday is YYYY-MM-DD, null removes it; a card with born_at or birthday_other_calendar refuses both (BIRTHDAY_REFUSED). Any other change of a card with born_at makes the mail server store that moment in UTC: an offset that a phone gave it is lost, and the phone can then show the day before or after. This server cannot see whether there was one, so tell the person. An entry or name that the card also holds in another language, a name with a second display name, and an address that a separate postal label can belong to are refused (CONTACT_VALUE_REPEATED), because the old value would stay there. ${nameNote} Not idempotent: repeating a call that swaps two values swaps them back. On WRITE_OUTCOME_UNKNOWN, read the contact before retrying.`,
  input: {
    contact_id: id,
    name: line.optional(),
    given_name: part.nullable().optional(),
    middle_name: part.nullable().optional(),
    surname: part.nullable().optional(),
    emails: editsOf(
      z.strictObject({
        ...entryOf(email),
        types: contexts.optional(),
        label: part.nullable().optional(),
      }),
    ),
    phones: editsOf(
      z.strictObject({
        ...entryOf(phone),
        types: phoneTypes.optional(),
        label: part.nullable().optional(),
      }),
    ),
    organizations: editsOf(z.strictObject(entryOf(line))),
    titles: editsOf(z.strictObject(entryOf(line))),
    notes: editsOf(z.strictObject(entryOf(note))),
    addresses: editsOf(
      z.strictObject({ ...entryOf(address), types: contexts.optional() }),
    ),
    birthday: birthday.nullable().optional(),
  },
  check: changesSomething("contact_id"),
  inTurn: true,
  async run(input, { jmap, signal, attempt }) {
    const stored = await loadCard(jmap, signal, input.contact_id);
    const edits: Parameters<typeof cardPatch>[1] = {};
    for (const field of listFields) {
      const list = input[field];
      if (list) edits[field] = edited(field, stored[field], list);
    }
    if (input.birthday !== undefined)
      edits.anniversaries = withBirthday(stored, input.birthday);
    const named = hasName(input) ? { name: nameWith(stored.name, input) } : {};
    refuseRepeated(stored, { ...named, ...edits });
    const patch = { ...named, ...cardPatch(stored, edits) };
    const [result] = await jmap.call(
      ["contacts"],
      [["ContactCard/set", { update: { [stored.id]: patch } }]],
      signal,
      { attempt },
    );
    single(result, "updated", stored.id);
    return { contact_id: stored.id };
  },
});

export const moveContact = tool({
  name: "pim_move_contact",
  effect: "change",
  description:
    "Move a contact from one address book to another. A contact can be in several address books, and it stays in every other one. Refused when it is not in from_address_book_id (NOT_IN_ADDRESS_BOOK), or when the target already holds a copy with the same UID (CONTACT_UID_TAKEN). Its contact_id and its groups stay. On a card with born_at, a move loses the offset like any change with pim_update_contact.",
  input: {
    contact_id: id,
    from_address_book_id: id,
    to_address_book_id: id,
  },
  check: (input) =>
    input.from_address_book_id === input.to_address_book_id
      ? "from_address_book_id and to_address_book_id must differ"
      : undefined,
  idempotent: true,
  inTurn: true,
  async run(input, { jmap, signal, attempt }) {
    const { from_address_book_id: from, to_address_book_id: to } = input;
    requireShortId(from, to);
    const stored = await loadCard(jmap, signal, input.contact_id);
    const books = trueKeys(stored.addressBookIds);
    if (!books.includes(from)) throw new SafeError("NOT_IN_ADDRESS_BOOK");
    const [target] = await jmap.call(
      ["contacts"],
      [["AddressBook/get", { ids: [to], properties: ["id"] }]],
      signal,
    );
    if (!entry(expect(getList, target).list, to))
      throw new SafeError("NOT_FOUND");
    // Stalwart answers inAddressBook from its store, but uid from the search index, which lags.
    const there = await inReadState(attempt, () =>
      cardsWhere(jmap, signal, { inAddressBook: to }),
    );
    if (
      there.some(({ id, uid }) => id !== stored.id && uid && uid === stored.uid)
    )
      throw new SafeError("CONTACT_UID_TAKEN");
    const after = [...new Set([...books, to])].filter((book) => book !== from);
    const patch = {
      addressBookIds: Object.fromEntries(after.map((book) => [book, true])),
      ...cardPatch(stored),
    };
    const [result] = await jmap.call(
      ["contacts"],
      [["ContactCard/set", { update: { [stored.id]: patch } }]],
      signal,
      { attempt },
    );
    single(result, "updated", stored.id);
    return { contact_id: stored.id, address_book_ids: after };
  },
});

export const deleteContact = tool({
  name: "pim_delete_contact",
  effect: "destroy",
  description:
    "Delete a contact card permanently. A group card is deleted without its members.",
  input: { contact_id: id },
  idempotent: true,
  async run(input, { jmap, signal, attempt }) {
    requireShortId(input.contact_id);
    const [result] = await jmap.call(
      ["contacts"],
      [["ContactCard/set", { destroy: [input.contact_id] }]],
      signal,
      {
        attempt,
      },
    );
    single(result, "destroyed", input.contact_id);
    return { deleted: input.contact_id };
  },
});

const contactIds = z.array(id).min(1).max(100);

async function uidsOf(jmap: Jmap, signal: AbortSignal, ids: string[]) {
  requireShortId(...ids);
  const [result] = await jmap.call(
    ["contacts"],
    [["ContactCard/get", { ids, properties: ["id", "uid"] }]],
    signal,
  );
  const { list } = expect(getList, result);
  return [...new Set(ids)].map((contactId) => {
    const found = entry(list, contactId);
    if (!found) throw new SafeError("NOT_FOUND");
    if (typeof found.uid !== "string" || !found.uid)
      throw new SafeError("CONTACT_UID_MISSING");
    return { contactId, uid: found.uid };
  });
}

async function loadGroup(jmap: Jmap, signal: AbortSignal, groupId: string) {
  const group = await loadCard(jmap, signal, groupId);
  if (group.kind !== "group") throw new SafeError("NOT_A_GROUP");
  return group;
}

export const createContactGroup = tool({
  name: "pim_create_contact_group",
  effect: "change",
  description:
    "Create a group card in an address book, with these contacts as members. The contacts can be in other address books. group_id is a contact_id too: rename the group with pim_update_contact and delete it with pim_delete_contact. Not idempotent: on WRITE_OUTCOME_UNKNOWN, look for the group with pim_search_contacts and kind group before retrying.",
  input: {
    address_book_id: id,
    name: line,
    contact_ids: contactIds.optional(),
  },
  async run(input, { jmap, signal, attempt }) {
    requireShortId(input.address_book_id);
    const members = input.contact_ids
      ? await uidsOf(jmap, signal, input.contact_ids)
      : [];
    const card = {
      ...newCard("group", input.address_book_id),
      name: { full: input.name },
      ...(members.length
        ? { members: Object.fromEntries(members.map(({ uid }) => [uid, true])) }
        : {}),
    };
    const [result] = await jmap.call(
      ["contacts"],
      [["ContactCard/set", { create: { new: card } }]],
      signal,
      { attempt },
    );
    return { group_id: created(result, "new"), uid: card.uid };
  },
});

export const addContactsToGroup = tool({
  name: "pim_add_contacts_to_group",
  effect: "change",
  description:
    "Add contacts to a group card. The group keeps the uid of a contact, not its contact_id, so a copy with the same uid in another address book becomes a member with it. added lists those that were not members before; the other members stay.",
  input: { group_id: id, contact_ids: contactIds },
  idempotent: true,
  inTurn: true,
  async run(input, { jmap, signal, attempt }) {
    const group = await loadGroup(jmap, signal, input.group_id);
    const members = trueKeys(group.members);
    const added = (await uidsOf(jmap, signal, input.contact_ids)).filter(
      ({ uid }) => !members.includes(uid),
    );
    if (added.length) {
      const patch = {
        ...(group.members
          ? Object.fromEntries(
              added.map(({ uid }) => [pointer("members", uid), true]),
            )
          : {
              members: Object.fromEntries(added.map(({ uid }) => [uid, true])),
            }),
        ...cardPatch(group),
      };
      const [result] = await jmap.call(
        ["contacts"],
        [["ContactCard/set", { update: { [group.id]: patch } }]],
        signal,
        { attempt },
      );
      single(result, "updated", group.id);
    }
    return {
      group_id: group.id,
      added: added.map(({ contactId }) => contactId),
    };
  },
});

export const removeContactsFromGroup = tool({
  name: "pim_remove_contacts_from_group",
  effect: "change",
  description:
    "Remove members from a group card by their uid, which pim_get_contact lists for the group. The contacts themselves stay. removed lists the UIDs that were members.",
  input: {
    group_id: id,
    member_uids: z.array(z.string().min(1).max(1000)).min(1).max(100),
  },
  idempotent: true,
  inTurn: true,
  async run(input, { jmap, signal, attempt }) {
    const group = await loadGroup(jmap, signal, input.group_id);
    const members = trueKeys(group.members);
    const removed = members.filter((uid) => input.member_uids.includes(uid));
    if (removed.length) {
      const patch = {
        ...Object.fromEntries(
          removed.map((uid) => [pointer("members", uid), null]),
        ),
        ...cardPatch(group),
      };
      const [result] = await jmap.call(
        ["contacts"],
        [["ContactCard/set", { update: { [group.id]: patch } }]],
        signal,
        { attempt },
      );
      single(result, "updated", group.id);
    }
    return { group_id: group.id, removed };
  },
});
