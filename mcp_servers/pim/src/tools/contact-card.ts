import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Jmap } from "../jmap/client.ts";
import { requireShortId } from "./ids.ts";
import { entry, expect, getList, queryPage } from "./schema.ts";

// Property names from calcard 0.3.2 src/jscontact/types.rs, which Stalwart 0.15.5 uses.
const entries = z.record(z.string(), z.record(z.string(), z.unknown()));
export type Entries = z.infer<typeof entries>;
type Entry = Entries[string];
const component = z.looseObject({ kind: z.string(), value: z.string() });
type Component = z.infer<typeof component>;
const nameSchema = z.looseObject({
  full: z.string().nullable().optional(),
  components: z.array(component).nullable().optional(),
});
type Name = z.infer<typeof nameSchema>;

export const listFields = [
  "emails",
  "phones",
  "organizations",
  "titles",
  "notes",
  "addresses",
] as const;
export type ListField = (typeof listFields)[number];
type EntryField = ListField | "anniversaries";

const named = entries.nullable().optional();
const rawLine = z.tuple(
  [z.string(), z.looseObject({ type: z.unknown().optional() })],
  z.unknown(),
);
const vCard = z.object({
  convertedProperties: z
    .record(
      z.string(),
      z.object({
        name: z.string().optional(),
        parameters: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .optional(),
  properties: z.array(rawLine).optional(),
});
export const card = z.looseObject({
  id: z.string(),
  uid: z.string().nullable().optional(),
  addressBookIds: z.record(z.string(), z.boolean()).nullable().optional(),
  kind: z.string().nullable().optional(),
  name: nameSchema.nullable().optional(),
  emails: named,
  phones: named,
  organizations: named,
  titles: named,
  notes: named,
  addresses: named,
  anniversaries: named,
  members: z.record(z.string(), z.boolean()).nullable().optional(),
  localizations: entries.nullable().optional(),
  vCard: vCard.optional(),
});
export type Card = z.infer<typeof card>;

export async function loadCard(
  jmap: Jmap,
  signal: AbortSignal,
  contactId: string,
): Promise<Card> {
  requireShortId(contactId);
  const ids = [contactId];
  const [shown, raw] = await jmap.call(
    ["contacts"],
    [
      ["ContactCard/get", { ids }],
      ["ContactCard/get", { ids, properties: ["id", "vCard"] }],
    ],
    signal,
  );
  const found = entry(expect(getList, shown).list, contactId);
  if (!found) throw new SafeError("NOT_FOUND");
  const vCard = entry(expect(getList, raw).list, contactId)?.vCard;
  return expect(card, { ...found, vCard });
}

const cardPage = queryPage.extend({
  total: z.number().int().nonnegative(),
  queryState: z.string(),
});
const summary = card.pick({ id: true, uid: true, name: true });

export async function cardsWhere(
  jmap: Jmap,
  signal: AbortSignal,
  filter: Record<string, unknown>,
) {
  const found: z.infer<typeof summary>[] = [];
  let state: string | undefined;
  let position = 0;
  for (;;) {
    const [query, get] = await jmap.call(
      ["contacts"],
      [
        [
          "ContactCard/query",
          {
            filter,
            sort: [{ property: "created" }],
            position,
            limit: 100,
            calculateTotal: true,
          },
        ],
        [
          "ContactCard/get",
          {
            "#ids": { resultOf: "c0", name: "ContactCard/query", path: "/ids" },
            properties: ["id", "uid", "name"],
          },
        ],
      ],
      signal,
    );
    const page = expect(cardPage, query);
    state ??= page.queryState;
    if (page.queryState !== state) throw new SafeError("STATE_CHANGED");
    found.push(...expect(z.object({ list: z.array(summary) }), get).list);
    position += page.ids.length;
    if (!page.ids.length || position >= page.total) return found;
  }
}

const spokenOrder = [
  "title",
  "given",
  "given2",
  "surname",
  "surname2",
  "generation",
  "credential",
];
const place = ({ kind }: Component) => spokenOrder.indexOf(kind);
const withoutSeparators = (components: Component[]) =>
  components.filter(({ kind }) => kind !== "separator");
const spoken = (components: Component[]) =>
  withoutSeparators(components)
    .toSorted((a, b) => place(a) - place(b))
    .map(({ value }) => value)
    .join(" ");

export const displayName = (name: Name | null | undefined) =>
  name?.full || spoken(name?.components ?? []) || null;

export interface NameInput {
  name?: string | undefined;
  given_name?: string | null | undefined;
  middle_name?: string | null | undefined;
  surname?: string | null | undefined;
}
const partsOf = (input: NameInput) =>
  [
    ["given", input.given_name],
    ["given2", input.middle_name],
    ["surname", input.surname],
  ] as const;
export const hasName = (input: NameInput) =>
  input.name !== undefined ||
  partsOf(input).some(([, value]) => value !== undefined);

function withPart(components: Component[], kind: string, value: string | null) {
  const at = components.findIndex((part) => part.kind === kind);
  const others = components.filter(
    (part, index) => part.kind !== kind || index === at,
  );
  if (value === null) return others.filter((part) => part.kind !== kind);
  if (at >= 0)
    return others.map((part) =>
      part.kind === kind ? { ...part, value } : part,
    );
  const before = others.findLastIndex(
    (part) => place(part) < spokenOrder.indexOf(kind),
  );
  return others.toSpliced(before + 1, 0, { kind, value });
}

// Stalwart indexes name components for name and text search, not the full
// name, so the parts of a name are stored as components.
export function nameWith(stored: Name | null | undefined, input: NameInput) {
  const before = stored?.components ?? [];
  let components = before;
  for (const [kind, value] of partsOf(input))
    if (value !== undefined) components = withPart(components, kind, value);
  const follows = !stored?.full || stored.full === spoken(before);
  const full = input.name ?? (follows ? spoken(components) : undefined);
  if (!full) throw new SafeError("CONTACT_NAME_REFUSED");
  return {
    ...stored,
    full,
    ...(components.length || stored?.components ? { components } : {}),
  };
}

const addressParts = {
  street: "name",
  locality: "locality",
  region: "region",
  postcode: "postcode",
  country: "country",
} as const;
export type Address = {
  [part in keyof typeof addressParts]?: string | undefined;
};
const addressComponents = (address: Address): Component[] =>
  Object.entries(addressParts).flatMap(([part, kind]) => {
    const value = address[part as keyof Address];
    return value === undefined ? [] : [{ kind, value }];
  });
const addressText = (entry: Entry) => {
  const { full, components } = expect(nameSchema, entry);
  return (
    full ||
    withoutSeparators(components ?? [])
      .map(({ value }) => value)
      .join(", ")
  );
};
const locationProperties = [
  "components",
  "full",
  "isOrdered",
  "defaultSeparator",
  "coordinates",
  "timeZone",
  "countryCode",
  "phoneticSystem",
  "phoneticScript",
];

const textField = {
  emails: "address",
  phones: "number",
  organizations: "name",
  titles: "name",
  notes: "note",
} as const;
function textOf(field: ListField, entry: Entry): string {
  if (field === "addresses") return addressText(entry);
  const text = entry[textField[field]];
  return typeof text === "string" ? text : "";
}

export const texts = (field: ListField, map: Entries | null | undefined) =>
  Object.values(map ?? {})
    .map((entry) => textOf(field, entry))
    .filter(Boolean);

export const contextTypes = ["private", "work"] as const;
export const featureTypes = [
  "mobile",
  "voice",
  "text",
  "video",
  "main-number",
  "textphone",
  "fax",
  "pager",
] as const;

export interface Edit {
  replaces?: string | undefined;
  value?: string | Address | null | undefined;
  types?: string[] | undefined;
  label?: string | null | undefined;
}

function changed(field: ListField, entry: Entry, edit: Edit): Entry {
  let next = { ...entry };
  if (typeof edit.value === "object" && edit.value)
    next = {
      ...Object.fromEntries(
        Object.entries(next).filter(
          ([name]) => !locationProperties.includes(name),
        ),
      ),
      components: addressComponents(edit.value),
    };
  else if (edit.value && field !== "addresses")
    next[textField[field]] = edit.value;
  if (edit.types)
    for (const [property, known] of [
      ["contexts", contextTypes],
      ["features", featureTypes],
    ] as const) {
      const names = [
        ...Object.keys(entry[property] ?? {}).filter(
          (name) => !known.some((one) => one === name),
        ),
        ...known.filter((name) => edit.types!.includes(name)),
      ];
      if (names.length)
        next[property] = Object.fromEntries(names.map((name) => [name, true]));
      else delete next[property];
    }
  if (edit.label) next.label = edit.label;
  if (edit.label === null) delete next.label;
  return next;
}

function freeKey(...maps: Entries[]) {
  let number = 1;
  while (maps.some((map) => Object.hasOwn(map, `k${number}`))) number++;
  return `k${number}`;
}

export function edited(
  field: ListField,
  stored: Entries | null | undefined,
  edits: Edit[],
): Entries {
  let next = { ...stored };
  for (const edit of edits) {
    const holding = (text: string) =>
      Object.keys(next).filter((key) => textOf(field, next[key]!) === text);
    const old = edit.replaces === undefined ? [] : holding(edit.replaces);
    if (edit.replaces !== undefined && old.length !== 1)
      throw new SafeError("CONTACT_ENTRY_REFUSED");
    const [key = freeKey(next, stored ?? {})] = old;
    if (edit.value === null) {
      const { [key]: _removed, ...rest } = next;
      next = rest;
      continue;
    }
    const entry = changed(
      field,
      next[key] ?? (field === "titles" ? { kind: "title" } : {}),
      edit,
    );
    if (holding(textOf(field, entry)).some((other) => other !== key))
      throw new SafeError("CONTACT_ENTRY_REFUSED");
    next[key] = entry;
  }
  return next;
}

const dateSchema = z.object({
  utc: z.string().optional(),
  year: z.number().optional(),
  month: z.number().optional(),
  day: z.number().optional(),
});
const births = (map: Entries | null | undefined) =>
  Object.entries(map ?? {}).filter(([, { kind }]) => kind === "birth");
const otherCalendar = ({ calendarScale: scale }: Entry) =>
  typeof scale === "string" && scale.toLowerCase() !== "gregorian"
    ? scale
    : null;

const birthDates = (contact: Card) =>
  births(contact.anniversaries).map(([, entry]) => ({
    ...expect(dateSchema, entry.date ?? {}),
    calendar: otherCalendar(entry),
  }));

export const bornAt = (contact: Card) =>
  birthDates(contact).find(({ utc }) => utc)?.utc ?? null;

function dateText({ year, month, day }: z.infer<typeof dateSchema>) {
  const two = (part: number) => String(part).padStart(2, "0");
  const parts = [
    year === undefined ? "-" : String(year).padStart(4, "0"),
    ...(month === undefined ? [] : [two(month)]),
    ...(month === undefined || day === undefined ? [] : [two(day)]),
  ];
  return parts.join() === "-" ? null : parts.join("-");
}

export function birthdaysOf(contact: Card) {
  const dates = birthDates(contact).flatMap(({ calendar, ...parts }) => {
    const date = dateText(parts);
    return date ? [{ calendar, date }] : [];
  });
  return {
    birthday: dates.find(({ calendar }) => !calendar)?.date ?? null,
    birthday_other_calendar: dates.find(({ calendar }) => calendar) ?? null,
  };
}

export function withBirthday(stored: Card, birthday: string | null): Entries {
  const map = stored.anniversaries ?? {};
  const [birth, ...more] = births(map);
  const inWords = stored.vCard?.properties?.some(([line]) => line === "bday");
  const [key, entry] = birth ?? [freeKey(map), { kind: "birth" }];
  if (more.length || inWords || bornAt(stored) || otherCalendar(entry))
    throw new SafeError("BIRTHDAY_REFUSED");
  if (birthday === null) {
    if (entry.place) throw new SafeError("BIRTHDAY_REFUSED");
    const { [key]: _removed, ...rest } = map;
    return rest;
  }
  const [year, month, day] = birthday.split("-").map(Number);
  return { ...map, [key]: { ...entry, date: { year, month, day } } };
}

export const pointer = (...parts: string[]) =>
  parts
    .map((part) => part.replaceAll("~", "~0").replaceAll("/", "~1"))
    .join("/");
const pointerParts = (path: string) =>
  path
    .split("/")
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));

/** Home or work, or undefined for an address or a label that is neither or both. */
function placeType(types: string[]) {
  const home = types.includes("home") || types.includes("private");
  const work = types.includes("work");
  return home === work ? undefined : home ? "home" : "work";
}

export function refuseRepeated(
  stored: Card,
  edits: Partial<Record<EntryField | "name", unknown>>,
) {
  const translated = Object.values(stored.localizations ?? {}).flatMap(
    (patch) => Object.keys(patch).map(pointerParts),
  );
  const lines = stored.vCard?.properties ?? [];
  const secondName = lines.some(([line]) => line === "fn" || line === "n");
  const labels = lines
    .filter(([line]) => line === "label")
    .map(([, { type }]) => placeType(String(type).toLowerCase().split(",")));
  const labelled = (address: Entry) => {
    const own = placeType(Object.keys(address.contexts ?? {}));
    return labels.some((type) => !type || !own || type === own);
  };
  for (const [field, after] of Object.entries(edits)) {
    const before = expect(z.looseObject({}), stored[field] ?? {});
    const next = expect(z.looseObject({}), after);
    const touched = Object.keys(before).filter(
      (key) => before[key] !== next[key],
    );
    const repeated =
      (field === "name" && secondName) ||
      (field === "addresses" &&
        touched.some((key) => labelled(stored.addresses![key]!))) ||
      translated.some(
        ([name, key = ""]) =>
          name === field && (field === "name" || touched.includes(key)),
      );
    if (touched.length && repeated)
      throw new SafeError("CONTACT_VALUE_REPEATED");
  }
}

const appleLabel = "x-ablabel";
const isUri = (value: unknown) =>
  typeof value === "string" && /^[a-z][a-z\d+.-]*:\S+$/i.test(value);

// Stalwart 0.15.5 shows the calendar of a date beside the date, but writes these four to the vCard only from inside it.
const writtenCalendars = ["chinese", "islamic-civil", "hebrew", "ethiopic"];
function withCalendar(entry: Entry): Entry {
  const { calendarScale, ...rest } = entry;
  return writtenCalendars.some((name) => name === calendarScale)
    ? { ...rest, date: { ...Object(entry.date), calendarScale } }
    : entry;
}

// Stalwart 0.15.5 gives custom labels (X-ABLabel) to the wrong entries, so they go back as raw vCard lines.
export function cardPatch(
  stored: Card,
  edits: Partial<Record<EntryField, Entries>> = {},
): Record<string, unknown> {
  const converted = Object.entries(stored.vCard?.convertedProperties ?? {}).map(
    ([path, { name, parameters }]) => ({
      path,
      parts: pointerParts(path),
      isLabel: name === appleLabel,
      parameters: parameters ?? {},
    }),
  );
  const storedEntries = (field: string) => expect(entries, stored[field] ?? {});
  const fields = new Map<string, Entries>(Object.entries(edits));
  const lines: unknown[] = [];
  for (const { parts, isLabel, parameters } of converted) {
    const [field, key] = parts;
    if (!isLabel || !field || !key) continue;
    const map = fields.get(field) ?? storedEntries(field);
    const { label, ...rest } = map[key] ?? {};
    fields.set(field, map[key] ? { ...map, [key]: rest } : map);
    if (typeof label === "string")
      lines.push([appleLabel, parameters, "unknown", label]);
  }
  const dates = fields.get("anniversaries") ?? storedEntries("anniversaries");
  fields.set(
    "anniversaries",
    Object.fromEntries(
      Object.entries(dates).map(([key, date]) => [key, withCalendar(date)]),
    ),
  );
  const patch: Record<string, unknown> = {};
  for (const [field, map] of fields) {
    const before = storedEntries(field);
    const keys = Object.keys(before);
    if (!keys.length && !Object.keys(map).length) continue;
    if (!keys.length || keys.some((key) => !Object.hasOwn(map, key)))
      patch[field] = Object.keys(map).length ? map : null;
    else
      for (const [key, value] of Object.entries(map))
        if (JSON.stringify(value) !== JSON.stringify(before[key]))
          patch[pointer(field, key)] = value;
  }
  for (const { path, parts, parameters } of converted) {
    const [field = "", key = "", property = ""] = parts;
    const map = fields.get(field);
    if (parts.length !== 3 || !map) continue;
    const line = ["vCard", "convertedProperties", path];
    const value = map[key]?.[property];
    if (value === undefined) patch[pointer(...line)] = null;
    else if (
      parameters.value !== undefined &&
      value !== storedEntries(field)[key]?.[property] &&
      !isUri(value)
    )
      patch[pointer(...line, "parameters", "value")] = null;
  }
  if (lines.length)
    patch["vCard/properties"] = [...(stored.vCard?.properties ?? []), ...lines];
  return patch;
}
