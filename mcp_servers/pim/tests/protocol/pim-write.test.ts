import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { answer } from "../fixtures/answer.ts";

let env: Connected;
afterEach(() => env.stop());
const methods = () =>
  env.stalwart.jmapRequests.flatMap((request) =>
    request.calls.map(([name]) => name),
  );
const setArgs = (method: string): Record<string, any> =>
  env.stalwart.jmapRequests
    .flatMap((request) => request.calls)
    .find(([name]) => name === method)![1];

const stored = {
  "@type": "Event",
  id: "ev1",
  baseEventId: "ev1",
  start: "2026-11-12T09:30:00",
  duration: "PT1H",
  timeZone: "Asia/Seoul",
};
const people = {
  p1: { "@type": "Participant", calendarAddress: "mailto:friend@example.test" },
};
const found = { ...stored, id: "found" };

describe("calendar", () => {
  test("creates a timed event without scheduling messages", async () => {
    env = await connected({ tools: ["pim_create_event"] });
    env.stalwart.jmap = answer({
      "CalendarEvent/set": { created: { new: { id: "ev9" } } },
    });
    const result = await env.call("pim_create_event", {
      calendar_id: "c1",
      title: "Dentist",
      start: "2026-11-12T09:30:00",
      time_zone: "Asia/Seoul",
      duration: "PT1H",
      location: "Clinic",
      description: "Bring card",
    });
    expect(result.structured).toMatchObject({
      event_id: "ev9",
      uid: expect.any(String),
    });
    const args = setArgs("CalendarEvent/set");
    expect(args.sendSchedulingMessages).toBe(false);
    expect(args.create).toEqual({
      new: {
        "@type": "Event",
        uid: result.structured!.uid,
        calendarIds: { c1: true },
        title: "Dentist",
        start: "2026-11-12T09:30:00",
        timeZone: "Asia/Seoul",
        duration: "PT1H",
        showWithoutTime: false,
        description: "Bring card",
        locations: { l1: { "@type": "Location", name: "Clinic" } },
      },
    });
  });

  test("an all-day event is floating and needs a whole-day start", async () => {
    env = await connected({ tools: ["pim_create_event"] });
    env.stalwart.jmap = answer({
      "CalendarEvent/set": { created: { new: { id: "ev9" } } },
    });
    await env.call("pim_create_event", {
      calendar_id: "c1",
      title: "Trip",
      start: "2026-11-20T00:00:00",
      duration: "P3D",
      all_day: true,
    });
    expect(setArgs("CalendarEvent/set").create.new).toMatchObject({
      showWithoutTime: true,
      timeZone: null,
      duration: "P3D",
    });
    const bad = await env.client.callTool({
      name: "pim_create_event",
      arguments: {
        calendar_id: "c1",
        title: "x",
        start: "2026-11-20T10:00:00",
        duration: "PT1H",
        all_day: true,
      },
    });
    expect(bad.isError).toBe(true);
  });

  const writing = async (...list: object[]) => {
    env = await connected({ tools: ["pim_update_event", "pim_delete_event"] });
    env.stalwart.jmap = answer({
      "CalendarEvent/get": { list, notFound: [] },
      "CalendarEvent/set": { updated: { ev1: null }, destroyed: ["ev1"] },
    });
  };
  const refusal = async (tool: string, input: Record<string, unknown>) =>
    (await env.call(tool, input)).error;

  test("changes the stored event behind an ID from a search", async () => {
    await writing(found, stored);
    expect(
      (
        await env.call("pim_update_event", {
          event_id: "found",
          title: "Moved",
          location: null,
        })
      ).structured,
    ).toEqual({ event_id: "found" });
    expect(setArgs("CalendarEvent/set")).toMatchObject({
      update: { ev1: { title: "Moved", locations: null } },
      sendSchedulingMessages: false,
    });
    env.stalwart.jmapRequests.length = 0;
    expect(
      (await env.call("pim_delete_event", { event_id: "found" })).structured,
    ).toEqual({ deleted: "found" });
    expect(setArgs("CalendarEvent/set")).toMatchObject({
      destroy: ["ev1"],
      sendSchedulingMessages: false,
    });
  });

  test.each([
    ["participants", { participants: people }],
    [
      "participants in one occurrence",
      {
        recurrenceRule: { frequency: "weekly" },
        recurrenceOverrides: {
          "2026-11-19T09:30:00": { participants: people },
        },
      },
    ],
    ["participants in an unknown shape", { participants: [people.p1] }],
  ])("refuses an event with %s", async (_case, fields) => {
    await writing({ ...stored, ...fields });
    const event_id = "ev1";
    for (const error of [
      await refusal("pim_update_event", { event_id, title: "Moved" }),
      await refusal("pim_delete_event", { event_id }),
    ])
      expect(error?.code).toBe("PARTICIPANTS_REFUSED");
    expect(methods()).not.toContain("CalendarEvent/set");
  });

  test("refuses one occurrence and points at the series", async () => {
    await writing(
      { ...found, recurrenceId: "2026-11-12T09:30:00" },
      { ...stored, recurrenceRule: { frequency: "weekly" } },
    );
    const event_id = "found";
    for (const error of [
      await refusal("pim_update_event", { event_id, title: "Moved" }),
      await refusal("pim_delete_event", { event_id }),
    ]) {
      expect(error?.code).toBe("OCCURRENCE_REFUSED");
      expect(error?.message).toContain("base_event_id");
    }
    expect(methods()).not.toContain("CalendarEvent/set");
    expect(
      await refusal("pim_delete_event", { event_id: "ev1" }),
    ).toBeUndefined();
  });

  test.each([
    ["a cancelled date", { "2026-11-19T09:30:00": { excluded: true } }],
    ["a changed date", { "2026-11-19T09:30:00": { title: "Late" } }],
    ["an added date", { "2026-11-20T09:30:00": {} }],
  ])("does not move a series with %s", async (_case, recurrenceOverrides) => {
    const recurrenceRule = { frequency: "weekly" };
    await writing({ ...stored, recurrenceRule, recurrenceOverrides });
    const event_id = "ev1";
    for (const change of [
      { start: "2026-11-12T10:30:00" },
      { time_zone: "Europe/Paris" },
      { all_day: false },
    ]) {
      const error = await refusal("pim_update_event", { event_id, ...change });
      expect(error?.code).toBe("EXCEPTIONS_REFUSED");
      expect(error?.message).toContain("Nothing was changed");
    }
    expect(methods()).not.toContain("CalendarEvent/set");
    expect(
      await refusal("pim_update_event", {
        event_id,
        title: "Moved",
        duration: "PT2H",
      }),
    ).toBeUndefined();
  });

  test("moves a series without exceptions", async () => {
    await writing({ ...stored, recurrenceRule: { frequency: "weekly" } });
    const start = "2026-11-12T10:30:00";
    await env.call("pim_update_event", { event_id: "ev1", start });
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual({ start });
  });

  test("does not find a task", async () => {
    await writing({ ...stored, "@type": "Task" });
    const event_id = "ev1";
    for (const error of [
      await refusal("pim_update_event", { event_id, title: "Moved" }),
      await refusal("pim_delete_event", { event_id }),
    ])
      expect(error?.code).toBe("NOT_FOUND");
    expect(methods()).not.toContain("CalendarEvent/set");
  });

  test.each([
    [
      "two locations",
      {
        l1: { "@type": "Location", name: "Hall" },
        l2: { "@type": "Location", name: "Room 1" },
      },
    ],
    [
      "coordinates",
      {
        l1: { "@type": "Location", name: "Hall", coordinates: "geo:37.5,127" },
      },
    ],
  ])("does not replace %s with one name", async (_case, locations) => {
    await writing({ ...stored, locations });
    const event_id = "ev1";
    for (const location of ["Room 2", null])
      expect(
        (await refusal("pim_update_event", { event_id, location }))?.code,
      ).toBe("LOCATION_REFUSED");
    expect(methods()).not.toContain("CalendarEvent/set");
    expect(
      await refusal("pim_update_event", { event_id, title: "Moved" }),
    ).toBeUndefined();
  });

  test("replaces a location that is only a name", async () => {
    await writing({
      ...stored,
      locations: { l1: { "@type": "Location", name: "Hall" } },
    });
    await env.call("pim_update_event", { event_id: "ev1", location: "Room 2" });
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
      locations: { l1: { "@type": "Location", name: "Room 2" } },
    });
  });

  test("all_day needs whole days from the call or the stored event", async () => {
    await writing(stored);
    const change = { event_id: "ev1", all_day: true };
    const start = "2026-11-12T00:00:00";
    for (const input of [
      change,
      { ...change, start },
      { ...change, duration: "P1D" },
    ])
      expect((await refusal("pim_update_event", input))?.code).toBe(
        "ALL_DAY_REFUSED",
      );
    expect(methods()).not.toContain("CalendarEvent/set");
    await env.call("pim_update_event", { ...change, start, duration: "P1D" });
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
      start,
      duration: "P1D",
      showWithoutTime: true,
      timeZone: null,
    });
  });

  test("a stored all-day event keeps whole days and no time zone", async () => {
    await writing({
      ...stored,
      start: "2026-11-12T00:00:00",
      duration: "P1D",
      showWithoutTime: true,
    });
    const event_id = "ev1";
    for (const change of [
      { duration: "PT1H" },
      { start: "2026-11-13T09:00:00" },
      { time_zone: "Asia/Seoul" },
    ])
      expect(
        (await refusal("pim_update_event", { event_id, ...change }))?.code,
      ).toBe("ALL_DAY_REFUSED");
    expect(methods()).not.toContain("CalendarEvent/set");
    for (const change of [
      { title: "Moved" },
      { duration: "P2D" },
      { all_day: false, time_zone: "Asia/Seoul", duration: "PT1H" },
    ])
      expect(
        await refusal("pim_update_event", { event_id, ...change }),
      ).toBeUndefined();
  });

  test.each([
    ["no duration", undefined],
    ["an empty duration", "P"],
  ])("all_day needs a length when %s is stored", async (_case, duration) => {
    const start = "2026-11-12T00:00:00";
    await writing({ ...stored, start, duration });
    const change = { event_id: "ev1", all_day: true };
    for (const input of [change, { ...change, start }])
      expect((await refusal("pim_update_event", input))?.code).toBe(
        "ALL_DAY_REFUSED",
      );
    expect(methods()).not.toContain("CalendarEvent/set");
    expect(
      await refusal("pim_update_event", { ...change, duration: "P1D" }),
    ).toBeUndefined();
  });

  test.each([
    ["start and duration", "2026-11-12T00:00:00", {}],
    ["duration", "2026-11-12T09:30:00", { start: "2026-11-13T00:00:00" }],
  ])("all_day takes the stored %s", async (_case, start, given) => {
    await writing({ ...stored, start, duration: "P1D" });
    expect(
      await refusal("pim_update_event", {
        event_id: "ev1",
        all_day: true,
        ...given,
      }),
    ).toBeUndefined();
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
      ...given,
      showWithoutTime: true,
      timeZone: null,
    });
  });

  test("participants cannot even be supplied", async () => {
    env = await connected({ tools: ["pim_create_event"] });
    const result = await env.client.callTool({
      name: "pim_create_event",
      arguments: {
        calendar_id: "c1",
        title: "x",
        start: "2026-11-12T09:30:00",
        duration: "PT1H",
        participants: [],
      },
    });
    expect(result.isError).toBe(true);
  });
});

describe("contact", () => {
  test("creates a JSContact card", async () => {
    env = await connected({ tools: ["pim_create_contact"] });
    env.stalwart.jmap = answer({
      "ContactCard/set": { created: { new: { id: "k9" } } },
    });
    const result = await env.call("pim_create_contact", {
      address_book_id: "b1",
      given_name: "Ada",
      surname: "Example",
      emails: ["ada@example.test"],
      phones: ["+82 10 0000 0000"],
      organization: "Example Org",
      note: "Met at a conference",
    });
    expect(result.structured).toMatchObject({
      contact_id: "k9",
      uid: expect.any(String),
    });
    expect(setArgs("ContactCard/set").create.new).toEqual({
      "@type": "Card",
      version: "1.0",
      uid: result.structured!.uid,
      kind: "individual",
      addressBookIds: { b1: true },
      name: {
        full: "Ada Example",
        components: [
          { "@type": "NameComponent", kind: "given", value: "Ada" },
          { "@type": "NameComponent", kind: "surname", value: "Example" },
        ],
      },
      emails: { e1: { "@type": "EmailAddress", address: "ada@example.test" } },
      phones: { p1: { "@type": "Phone", number: "+82 10 0000 0000" } },
      organizations: { o1: { "@type": "Organization", name: "Example Org" } },
      notes: { n1: { "@type": "Note", note: "Met at a conference" } },
    });
  });

  test("a display name alone is stored without components", async () => {
    env = await connected({ tools: ["pim_create_contact"] });
    env.stalwart.jmap = answer({
      "ContactCard/set": { created: { new: { id: "k9" } } },
    });
    await env.call("pim_create_contact", {
      address_book_id: "b1",
      name: "Example Org Desk",
    });
    expect(setArgs("ContactCard/set").create.new.name).toEqual({
      full: "Example Org Desk",
    });
    const nameless = await env.client.callTool({
      name: "pim_create_contact",
      arguments: { address_book_id: "b1" },
    });
    expect(nameless.isError).toBe(true);
  });

  test("updates replace the given fields and deletes are confirmed", async () => {
    env = await connected({
      tools: ["pim_update_contact", "pim_delete_contact"],
    });
    env.stalwart.jmap = answer({
      "ContactCard/set": { updated: { k1: null }, destroyed: ["k1"] },
    });
    await env.call("pim_update_contact", {
      contact_id: "k1",
      emails: [],
      organization: null,
    });
    expect(setArgs("ContactCard/set").update).toEqual({
      k1: { emails: null, organizations: null },
    });
    expect(
      (await env.call("pim_delete_contact", { contact_id: "k1" })).structured,
    ).toEqual({ deleted: "k1" });
  });
});
