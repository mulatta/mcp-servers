import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { contactCards } from "../fixtures/contacts.ts";
import { tools } from "../../src/tools/index.ts";

let env: Connected;
beforeEach(async () => {
  env = await connected({ tools: tools.map((tool) => tool.name) });
});
afterEach(() => env.stop());

const writes = () =>
  env.stalwart.jmapRequests
    .flatMap((request) => request.calls)
    .filter(([name]) => name === "ContactCard/set")
    .map(([, args]) => args as Record<string, any>);
const update = (args: Record<string, unknown>) =>
  env.call("pim_update_contact", { contact_id: "c1", ...args });
const patch = () => {
  expect(writes()).toHaveLength(1);
  return writes()[0]!.update.c1;
};

const ada = {
  id: "c1",
  uid: "urn:uuid:ada",
  addressBookIds: { b1: true, b2: true },
  name: {
    full: "Ada King Lovelace",
    components: [
      { kind: "surname", value: "Lovelace" },
      { kind: "given", value: "Ada" },
      { kind: "given2", value: "King" },
    ],
    sortAs: { surname: "lovelace" },
  },
  emails: {
    k1: {
      address: "ada@example.test",
      contexts: { internet: true, private: true, pref: true },
    },
    k2: { address: "club@example.test", label: "Club" },
    k3: { address: "school@example.test", label: "School" },
  },
  phones: {
    k1: {
      number: "+1 555 0100",
      contexts: { private: true },
      features: { mobile: true },
    },
  },
  organizations: {
    k1: { name: "Example Org", units: [{ name: "Engines" }] },
    k2: { name: "Second Org" },
  },
  titles: { k1: { kind: "title", name: "Analyst" } },
  notes: { k1: { note: "First" }, k2: { note: "Second" } },
  addresses: {
    k1: {
      contexts: { private: true },
      coordinates: "geo:1,2",
      components: [
        { kind: "name", value: "1 Main St" },
        { kind: "locality", value: "Springfield" },
      ],
    },
  },
  anniversaries: {
    k1: { kind: "birth", date: { year: 1815, month: 12, day: 10 } },
  },
};
const plain = {
  ...ada,
  emails: { k1: ada.emails.k1 },
};
const lunar = (calendarScale: string) => ({
  anniversaries: {
    k1: {
      kind: "birth",
      calendarScale,
      date: { "@type": "PartialDate", year: 1970, month: 5, day: 6 },
    },
  },
});
const group = (name: string) => ({ parameters: { group: name } });
const label = (name: string) => ({ ...group(name), name: "x-ablabel" });
const labelled = {
  ...ada,
  vCard: {
    convertedProperties: {
      "emails/k2/address": group("item1"),
      "emails/k2/label": label("item1"),
      "emails/k3/address": group("item2"),
      "emails/k3/label": label("item2"),
    },
    properties: [["x-phonetic-first-name", {}, "unknown", "Eida"]],
  },
};
const labels = (...kept: [string, string][]) => [
  ["x-phonetic-first-name", {}, "unknown", "Eida"],
  ...kept.map(([item, text]) => [
    "x-ablabel",
    { group: item },
    "unknown",
    text,
  ]),
];

describe("pim_get_contact", () => {
  test("shows the values that an update can name", async () => {
    env.stalwart.jmap = contactCards(ada);
    const { structured } = await env.call("pim_get_contact", {
      contact_id: "c1",
    });
    expect(structured).toMatchObject({
      emails: ["ada@example.test", "club@example.test", "school@example.test"],
      organizations: ["Example Org", "Second Org"],
      titles: ["Analyst"],
      notes: ["First", "Second"],
      addresses: ["1 Main St, Springfield"],
      birthday: "1815-12-10",
      born_at: null,
    });
  });

  test("a moment of birth is not cut to a day", async () => {
    env.stalwart.jmap = contactCards({
      ...plain,
      anniversaries: {
        k1: { kind: "birth", date: { utc: "1990-05-05T15:30:00Z" } },
      },
    });
    expect(
      (await env.call("pim_get_contact", { contact_id: "c1" })).structured,
    ).toMatchObject({ birthday: null, born_at: "1990-05-05T15:30:00Z" });
  });

  test("a birthday of another calendar is not shown as a plain date", async () => {
    env.stalwart.jmap = contactCards({ ...plain, ...lunar("chinese") });
    expect(
      (await env.call("pim_get_contact", { contact_id: "c1" })).structured,
    ).toMatchObject({
      birthday: null,
      born_at: null,
      birthday_other_calendar: { calendar: "chinese", date: "1970-05-06" },
    });
    env.stalwart.jmap = contactCards({ ...plain, ...lunar("gregorian") });
    expect(
      (await env.call("pim_get_contact", { contact_id: "c1" })).structured,
    ).toMatchObject({ birthday: "1970-05-06", birthday_other_calendar: null });
  });
});

const phoneType =
  "vCard/convertedProperties/phones~1k1~1number/parameters/value";

describe("pim_update_contact", () => {
  test("is not called idempotent, because a repeated swap swaps back", async () => {
    env.stalwart.jmap = contactCards(plain);
    const { tools: listed } = await env.client.listTools();
    const { annotations } = listed.find(
      ({ name }) => name === "pim_update_contact",
    )!;
    expect(annotations).toMatchObject({ idempotentHint: false });
  });

  test("two changes at once both stay", async () => {
    const phones: Record<string, object> = { ...ada.phones };
    env.stalwart.jmap = (calls, using) => {
      const answers = contactCards({ ...plain, phones: { ...phones } })(
        calls,
        using,
      );
      for (const [, { update = {} }] of calls)
        for (const [path, phone] of Object.entries((update as any).c1 ?? {}))
          phones[path.replace("phones/", "")] = phone as object;
      return answers;
    };
    const both = await Promise.all(
      ["+1 555 0101", "+1 555 0102"].map((value) =>
        update({ phones: [{ value }] }),
      ),
    );
    expect(both.map(({ isError }) => isError)).toEqual([false, false]);
    expect(Object.values(phones)).toEqual([
      ada.phones.k1,
      { number: "+1 555 0101" },
      { number: "+1 555 0102" },
    ]);
  });

  test("a change that waited too long is not made later", async () => {
    await env.stop();
    env = await connected({ tools: ["pim_update_contact"], timeoutMs: 200 });
    let hangs = true;
    env.stalwart.jmap = (calls, using) =>
      hangs ? new Promise(() => {}) : contactCards(plain)(calls, using);
    const both = await Promise.all([
      update({ titles: [{ value: "Countess" }] }),
      update({ notes: [{ value: "Third" }] }),
    ]);
    expect(both.map(({ error }) => error?.code)).toEqual([
      "TIMEOUT",
      "TIMEOUT",
    ]);
    hangs = false;
    await update({ notes: [{ value: "Fourth" }] });
    expect(patch()).toEqual({ "notes/k3": { note: "Fourth" } });
  });

  test("a new number keeps the types of the old one", async () => {
    env.stalwart.jmap = contactCards(plain);
    await update({
      phones: [{ replaces: "+1 555 0100", value: "+1 555 0199" }],
    });
    expect(patch()).toEqual({
      "phones/k1": { ...ada.phones.k1, number: "+1 555 0199" },
    });
  });

  test.each<[string, string, Record<string, unknown>]>([
    ["a plain number", "+1 555 0199", { [phoneType]: null }],
    ["a URI", "tel:+15550199", {}],
  ])("a phone stored as a URI becomes %s", async (_case, value, type) => {
    env.stalwart.jmap = contactCards({
      ...plain,
      phones: { k1: { number: "tel:+15550100" } },
      vCard: {
        convertedProperties: {
          "phones/k1/number": { parameters: { value: "URI", group: "item1" } },
        },
      },
    });
    await update({ phones: [{ replaces: "tel:+15550100", value }] });
    expect(patch()).toEqual({ "phones/k1": { number: value }, ...type });
  });

  test("types keep what this tool does not name", async () => {
    env.stalwart.jmap = contactCards(plain);
    await update({
      emails: [{ replaces: "ada@example.test", types: ["work"] }],
      phones: [{ replaces: "+1 555 0100", types: ["fax"], label: "Desk" }],
    });
    expect(patch()).toEqual({
      "emails/k1": {
        address: "ada@example.test",
        contexts: { internet: true, pref: true, work: true },
      },
      "phones/k1": {
        number: "+1 555 0100",
        features: { fax: true },
        label: "Desk",
      },
    });
  });

  test("changes one organization and adds a title and a note", async () => {
    env.stalwart.jmap = contactCards(plain);
    await update({
      organizations: [{ replaces: "Example Org", value: "New Org" }],
      titles: [{ value: "Countess" }],
      notes: [{ value: "Third" }],
    });
    expect(patch()).toEqual({
      "organizations/k1": { name: "New Org", units: [{ name: "Engines" }] },
      "titles/k2": { kind: "title", name: "Countess" },
      "notes/k3": { note: "Third" },
    });
  });

  test("a new address drops the map position of the old one", async () => {
    env.stalwart.jmap = contactCards(plain);
    await update({
      addresses: [
        {
          replaces: "1 Main St, Springfield",
          value: { street: "2 Side St", country: "USA" },
        },
      ],
    });
    expect(patch()).toEqual({
      "addresses/k1": {
        contexts: { private: true },
        components: [
          { kind: "name", value: "2 Side St" },
          { kind: "country", value: "USA" },
        ],
      },
    });
  });

  test("a removal sends what stays, because null leaves an empty entry", async () => {
    env.stalwart.jmap = contactCards(plain);
    await update({
      notes: [{ replaces: "First", value: null }],
      titles: [{ replaces: "Analyst", value: null }],
    });
    expect(patch()).toEqual({
      notes: { k2: { note: "Second" } },
      titles: null,
    });
  });

  test("the first entry of a field is sent with the field", async () => {
    env.stalwart.jmap = contactCards({ id: "c1", name: { full: "Desk" } });
    await update({
      emails: [{ value: "desk@example.test", types: ["work"], label: "Desk" }],
      birthday: "1990-05-06",
    });
    expect(patch()).toEqual({
      emails: {
        k1: {
          address: "desk@example.test",
          contexts: { work: true },
          label: "Desk",
        },
      },
      anniversaries: {
        k1: { kind: "birth", date: { year: 1990, month: 5, day: 6 } },
      },
    });
  });

  test("custom labels of other clients go back as they came", async () => {
    env.stalwart.jmap = contactCards(labelled);
    await update({ birthday: "1815-12-11" });
    expect(patch()).toEqual({
      "anniversaries/k1": {
        kind: "birth",
        date: { year: 1815, month: 12, day: 11 },
      },
      "emails/k2": { address: "club@example.test" },
      "emails/k3": { address: "school@example.test" },
      "vCard/convertedProperties/emails~1k2~1label": null,
      "vCard/convertedProperties/emails~1k3~1label": null,
      "vCard/properties": labels(["item1", "Club"], ["item2", "School"]),
    });
  });

  test("a removed entry takes only its own label along", async () => {
    env.stalwart.jmap = contactCards(labelled);
    await update({ emails: [{ replaces: "club@example.test", value: null }] });
    expect(patch()).toMatchObject({
      emails: { k1: ada.emails.k1, k3: { address: "school@example.test" } },
      "vCard/convertedProperties/emails~1k2~1label": null,
      "vCard/properties": labels(["item2", "School"]),
    });
  });

  test("one part of the name keeps the others", async () => {
    env.stalwart.jmap = contactCards(plain);
    await update({ surname: "Byron" });
    expect(patch()).toEqual({
      name: {
        full: "Ada King Byron",
        components: [
          { kind: "surname", value: "Byron" },
          { kind: "given", value: "Ada" },
          { kind: "given2", value: "King" },
        ],
        sortAs: { surname: "lovelace" },
      },
    });
  });

  test("null removes a part and a new part stands beside the others", async () => {
    env.stalwart.jmap = contactCards({
      id: "c1",
      name: {
        full: "Ada Lovelace",
        components: [
          { kind: "given", value: "Ada" },
          { kind: "surname", value: "Lovelace" },
        ],
      },
    });
    await update({ middle_name: "King", surname: null });
    expect(patch().name).toEqual({
      full: "Ada King",
      components: [
        { kind: "given", value: "Ada" },
        { kind: "given2", value: "King" },
      ],
    });
  });

  test("a display name of its own is not guessed", async () => {
    env.stalwart.jmap = contactCards({
      ...plain,
      name: { ...ada.name, full: "The Countess" },
    });
    expect((await update({ surname: "Byron" })).error?.code).toBe(
      "CONTACT_NAME_REFUSED",
    );
    expect(writes()).toHaveLength(0);
    await update({ surname: "Byron", name: "The Baroness" });
    expect(patch().name).toMatchObject({ full: "The Baroness" });
  });

  test.each<[string, Record<string, unknown>]>([
    ["is not there", { emails: [{ replaces: "x@example.test", value: null }] }],
    ["is there twice", { phones: [{ replaces: "1", value: "2" }] }],
    ["would be there twice", { emails: [{ value: "ada@example.test" }] }],
    [
      "takes the value of another",
      { notes: [{ replaces: "First", value: "Second" }] },
    ],
  ])("refuses an entry that %s", async (_case, args) => {
    env.stalwart.jmap = contactCards({
      ...plain,
      phones: { k1: { number: "1" }, k2: { number: "1", label: "Work" } },
    });
    expect((await update(args)).error?.code).toBe("CONTACT_ENTRY_REFUSED");
    expect(writes()).toHaveLength(0);
  });

  test.each<[string, Record<string, unknown>]>([
    [
      "several birthdays",
      {
        anniversaries: {
          k1: ada.anniversaries.k1,
          k2: { kind: "birth", date: { year: 1816 } },
        },
      },
    ],
    [
      "a moment of birth",
      {
        anniversaries: {
          k1: { kind: "birth", date: { utc: "1990-05-05T15:30:00Z" } },
        },
      },
    ],
    ["a birthday of another calendar", lunar("chinese")],
    [
      "a birthday in words",
      {
        anniversaries: {},
        vCard: { properties: [["bday", {}, "text", "circa 1800"]] },
      },
    ],
  ])("refuses a card with %s", async (_case, fields) => {
    env.stalwart.jmap = contactCards({ ...plain, ...fields });
    expect((await update({ birthday: "1990-05-06" })).error?.code).toBe(
      "BIRTHDAY_REFUSED",
    );
    expect(writes()).toHaveLength(0);
  });

  const home = "1 Main St, Springfield";
  const translated = {
    localizations: {
      ko: { "addresses/k1/components": [], "name/full": "에이다" },
    },
  };
  const labelLine = (type?: string | string[]) => ({
    vCard: {
      properties: [["label", type ? { type } : {}, "unknown", "1 Main"]],
    },
  });
  const secondName = {
    vCard: { properties: [["fn", {}, "unknown", "The Countess"]] },
  };
  test.each<[string, Record<string, unknown>, Record<string, unknown>]>([
    [
      "a translated address",
      translated,
      { addresses: [{ replaces: home, value: null }] },
    ],
    ["a translated name", translated, { surname: "Byron" }],
    ["a second display name", secondName, { surname: "Byron" }],
    [
      "an address with a label line",
      labelLine(["dom", "HOME"]),
      { addresses: [{ replaces: home, value: { street: "2 Side St" } }] },
    ],
    [
      "an address beside a label line without a type",
      labelLine(),
      { addresses: [{ replaces: home, value: null }] },
    ],
    [
      "an address without a type beside a label line",
      { ...labelLine("HOME"), addresses: { k1: { full: "3 Bare St" } } },
      { addresses: [{ replaces: "3 Bare St", value: null }] },
    ],
  ])("refuses to change %s", async (_case, fields, args) => {
    env.stalwart.jmap = contactCards({ ...plain, ...fields });
    expect((await update(args)).error?.code).toBe("CONTACT_VALUE_REPEATED");
    expect(writes()).toHaveLength(0);
    const beside = await update({
      addresses: [{ value: { street: "3 New St" } }],
      notes: [{ replaces: "First", value: null }],
    });
    expect(beside.isError).toBe(false);
  });

  test("changes an address when the label line is of the other type", async () => {
    env.stalwart.jmap = contactCards({ ...plain, ...labelLine("WORK") });
    const value = { street: "2 Side St" };
    await update({ addresses: [{ replaces: home, value }] });
    expect(patch()).toEqual({
      "addresses/k1": {
        contexts: { private: true },
        components: [{ kind: "name", value: "2 Side St" }],
      },
    });
  });

  test("another change keeps the calendar of a birthday", async () => {
    env.stalwart.jmap = contactCards({ ...plain, ...lunar("chinese") });
    await update({ notes: [{ replaces: "First", value: "Changed" }] });
    expect(patch()).toEqual({
      "notes/k1": { note: "Changed" },
      "anniversaries/k1": {
        kind: "birth",
        date: {
          "@type": "PartialDate",
          year: 1970,
          month: 5,
          day: 6,
          calendarScale: "chinese",
        },
      },
    });
  });

  test("a birthday is not removed together with a birthplace", async () => {
    env.stalwart.jmap = contactCards({
      ...plain,
      anniversaries: {
        k1: { ...ada.anniversaries.k1, place: { full: "London" } },
      },
    });
    expect((await update({ birthday: null })).error?.code).toBe(
      "BIRTHDAY_REFUSED",
    );
    expect(writes()).toHaveLength(0);
  });
});
