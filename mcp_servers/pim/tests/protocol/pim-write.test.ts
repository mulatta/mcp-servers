import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { answer } from "../fixtures/answer.ts";
import { serveCalendars } from "../fixtures/caldav.ts";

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

  const date = { parameters: { value: "DATE" } };
  const dated = { name: "vevent", convertedProperties: { start: date } };

  test("an all-day event is a date without a time zone", async () => {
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
      iCalendar: dated,
    });
  });

  test.each([
    [{}, "Asia/Seoul"],
    [{ time_zone: "America/New_York" }, "America/New_York"],
    [{ start: "2026-11-20T00:00:00", duration: "P1D", all_day: true }, null],
  ])("with a configured time zone, %j is in %s", async (input, zone) => {
    env = await connected({
      tools: ["pim_create_event"],
      timeZone: "Asia/Seoul",
    });
    env.stalwart.jmap = answer({
      "CalendarEvent/set": { created: { new: { id: "ev9" } } },
    });
    await env.call("pim_create_event", {
      calendar_id: "c1",
      title: "Dentist",
      start: "2026-11-12T09:30:00",
      duration: "PT1H",
      ...input,
    });
    expect(setArgs("CalendarEvent/set").create.new.timeZone).toBe(zone);
    const [tool] = (await env.client.listTools()).tools;
    expect(tool!.description).toContain("which is Asia/Seoul");
  });

  test("a change without a time zone keeps the stored one", async () => {
    env = await connected({
      tools: ["pim_update_event"],
      timeZone: "America/New_York",
    });
    env.stalwart.jmap = answer({
      "CalendarEvent/get": { list: [stored], notFound: [] },
      "CalendarEvent/set": { updated: { ev1: null } },
    });
    await env.call("pim_update_event", {
      event_id: "ev1",
      start: "2026-11-13T10:00:00",
    });
    const [patch] = Object.values(setArgs("CalendarEvent/set").update);
    expect(patch).toEqual({ start: "2026-11-13T10:00:00" });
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

  const lines = (...all: string[]) =>
    [
      "BEGIN:VCALENDAR",
      "BEGIN:VEVENT",
      "UID:entry",
      ...all,
      "END:VEVENT",
      "END:VCALENDAR",
      "",
    ].join("\r\n");
  const movedDate = lines("RECURRENCE-ID;VALUE=DATE:20261113");
  test.each<[string, string | null, boolean]>([
    ["that has none", lines(), true],
    ["in which one date moved", movedDate, false],
    ["whose file cannot be read", null, false],
    [
      "whose file is not the one found",
      lines().replace("entry", "other"),
      false,
    ],
  ])(
    "looks into the calendar file for changed dates of an all-day series %s",
    async (_case, file, fits) => {
      await writing({
        ...stored,
        uid: "a&b",
        start: "2026-11-12T00:00:00",
        duration: "P1D",
        timeZone: null,
        recurrenceRule: { frequency: "daily", count: 3 },
        iCalendar: dated,
      });
      const calendars = serveCalendars(env.stalwart);
      calendars.stored = { uid: "a&b", "@type": "Event" };
      if (file) calendars.files.set(calendars.path, file);
      else env.stalwart.dav = () => new Response(null, { status: 502 });
      const event_id = "ev1";
      for (const change of [
        { start: "2026-11-13T00:00:00" },
        { all_day: true },
      ]) {
        env.stalwart.jmapRequests.length = 0;
        expect(
          (await refusal("pim_update_event", { event_id, ...change }))?.code,
        ).toBe(fits ? undefined : "EXCEPTIONS_REFUSED");
        expect(methods().includes("CalendarEvent/set")).toBe(fits);
      }
    },
  );

  describe("an all-day series of which a phone changed one date", () => {
    const vevent = (...lines: string[]) =>
      ["BEGIN:VEVENT", "UID:entry", ...lines, "END:VEVENT", ""].join("\r\n");
    const alarm = ["BEGIN:VALARM", "ATTENDEE:mailto:me@example.test"];
    const series = vevent("RRULE:FREQ=DAILY", ...alarm, "END:VALARM");
    const changed = (...lines: string[]) =>
      vevent("RECURRENCE-ID;VALUE=DATE:20261113", ...lines);
    const guest = "ATTENDEE;CN=Friend:mailto:friend@example.test";
    const copy = "/dav/cal/tester/default/copy";
    const allDay = {
      ...stored,
      uid: "a&b",
      start: "2026-11-12T00:00:00",
      duration: "P1D",
      timeZone: null,
      recurrenceRule: { frequency: "daily", count: 3 },
      iCalendar: dated,
    };
    const beginsWithDate = {
      ...stored,
      uid: "a&b",
      iCalendar: { properties: [["recurrence-id", {}, "DATE", "20261113"]] },
    };
    const serve = async (event: object, ...texts: string[]) => {
      await writing(event);
      const calendars = serveCalendars(env.stalwart);
      calendars.stored = { uid: "a&b", "@type": "Event" };
      for (const [index, text] of texts.entries())
        calendars.files.set(index ? copy : calendars.path, text);
      return calendars;
    };
    const remove = async () =>
      (await refusal("pim_delete_event", { event_id: "ev1" }))?.code;
    const change = async (fields: object) =>
      (await refusal("pim_update_event", { event_id: "ev1", ...fields }))?.code;

    test.each([
      ["another calendar", { calendar_id: "c2" }],
      ["another title", { title: "Fair" }],
      ["another start", { start: "2026-11-13T00:00:00" }],
    ])("takes %s only when no friend is invited", async (_case, fields) => {
      for (const [text, code] of [
        [series + changed(guest), "PARTICIPANTS_REFUSED"],
        [undefined, "EXCEPTIONS_REFUSED"],
        [series, undefined],
      ] as const) {
        await serve(allDay, ...(text ? [text] : []));
        if (!text) env.stalwart.dav = () => new Response(null, { status: 502 });
        expect(await change(fields)).toBe(code);
        expect(methods().includes("CalendarEvent/set")).toBe(!code);
        await env.stop();
      }
    });

    test("keeps a changed date beside a new title", async () => {
      await serve(allDay, series + changed());
      expect(await change({ title: "Fair" })).toBeUndefined();
    });

    test.each<[string, string | undefined, object, string[]]>([
      ["its own series", undefined, allDay, [series]],
      ["a changed date", undefined, allDay, [series + changed()]],
      [
        "an invited friend on an added date",
        "PARTICIPANTS_REFUSED",
        {
          ...allDay,
          recurrenceRule: undefined,
          recurrenceOverrides: { "2026-11-13T00:00:00": {} },
        },
        [vevent("RDATE;VALUE=DATE:20261113") + changed(guest)],
      ],
      [
        "an invited friend",
        "PARTICIPANTS_REFUSED",
        allDay,
        [series + changed(...alarm, "END:VALARM", guest)],
      ],
      [
        "an organizer alone",
        "PARTICIPANTS_REFUSED",
        allDay,
        [series + changed("ORGANIZER;CN=Friend:mailto:friend@example.test")],
      ],
      [
        "an invited friend in another copy",
        "PARTICIPANTS_REFUSED",
        allDay,
        [series, series + changed(guest)],
      ],
      [
        "an invited friend beside the date that comes first",
        "PARTICIPANTS_REFUSED",
        beginsWithDate,
        [changed() + vevent("RRULE:FREQ=DAILY", guest)],
      ],
    ])("deletes a series with %s: %s", async (_case, code, event, texts) => {
      await serve(event, ...texts);
      expect(await remove()).toBe(code);
      expect(methods().includes("CalendarEvent/set")).toBe(!code);
    });

    test("is not deleted when a file cannot be read", async () => {
      await serve(allDay);
      env.stalwart.dav = () => new Response(null, { status: 502 });
      expect(await remove()).toBe("EXCEPTIONS_REFUSED");
      expect(methods()).not.toContain("CalendarEvent/set");
    });

    test("does not move when only another copy has the changed date", async () => {
      const move = { event_id: "ev1", start: "2026-11-13T00:00:00" };
      for (const [texts, code] of [
        [[series, series + changed()], "EXCEPTIONS_REFUSED"],
        [[series + changed(), series], "EXCEPTIONS_REFUSED"],
        [[series, series], undefined],
      ] as const) {
        await serve(allDay, ...texts);
        expect((await refusal("pim_update_event", move))?.code).toBe(code);
        await env.stop();
      }
    });

    test("does not move when one of the calendars cannot be read", async () => {
      await serve(allDay, series);
      const { dav } = env.stalwart;
      env.stalwart.dav = (request, path) =>
        request.method === "REPORT" && path.endsWith("/default/")
          ? new Response(null, { status: 502 })
          : dav!(request, path);
      expect(
        (
          await refusal("pim_update_event", {
            event_id: "ev1",
            start: "2026-11-13T00:00:00",
          })
        )?.code,
      ).toBe("EXCEPTIONS_REFUSED");
    });
  });

  test("a file that begins with a changed date takes no change", async () => {
    await writing({
      ...stored,
      iCalendar: {
        ...dated,
        properties: [["recurrence-id", {}, "DATE", "20261113"]],
      },
    });
    const error = await refusal("pim_update_event", {
      event_id: "ev1",
      title: "Moved",
    });
    expect(error?.code).toBe("EXCEPTIONS_REFUSED");
    expect(methods()).not.toContain("CalendarEvent/set");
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
      iCalendar: dated,
    });
  });

  test("all_day removes the time zones and the end of another client", async () => {
    await writing({
      ...stored,
      endTimeZone: "Asia/Tokyo",
      iCalendar: {
        name: "vevent",
        convertedProperties: {
          start: { parameters: { tzid: "Office Time" } },
          duration: { name: "dtend" },
        },
      },
    });
    const day = { start: "2026-11-12T00:00:00", duration: "P1D" };
    await env.call("pim_update_event", {
      event_id: "ev1",
      all_day: true,
      ...day,
    });
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
      ...day,
      showWithoutTime: true,
      timeZone: null,
      endTimeZone: null,
      "iCalendar/convertedProperties/start": date,
      "iCalendar/convertedProperties/duration": null,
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
      iCalendar: dated,
    });
  });

  test.each([
    ["all_day", { showWithoutTime: true }],
    ["nothing but its file, after a change over JMAP,", {}],
  ])("gives a date a time when %s says that it is one", async (_case, says) => {
    await writing({
      ...stored,
      start: "2026-11-12T00:00:00",
      duration: "P1D",
      timeZone: null,
      iCalendar: {
        name: "vevent",
        convertedProperties: {
          start: date,
          duration: { ...date, name: "dtend" },
        },
      },
      ...says,
    });
    const event_id = "ev1";
    const times = { start: "2026-11-13T09:00:00", duration: "PT1H" };
    for (const change of [times, { ...times, time_zone: "Asia/Seoul" }])
      expect(
        (await refusal("pim_update_event", { event_id, ...change }))?.code,
      ).toBe("ALL_DAY_REFUSED");
    const written = async (change: object) => {
      env.stalwart.jmapRequests.length = 0;
      await env.call("pim_update_event", { event_id, ...change });
      return setArgs("CalendarEvent/set").update.ev1;
    };
    const day = { start: "2026-11-13T00:00:00", duration: "P2D" };
    expect(await written(day)).toEqual(day);
    expect(
      await written({ ...times, time_zone: "Asia/Seoul", all_day: false }),
    ).toEqual({
      ...times,
      timeZone: "Asia/Seoul",
      showWithoutTime: false,
      "iCalendar/convertedProperties/start": null,
      "iCalendar/convertedProperties/duration": null,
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
      middle_name: "King",
      surname: "Example",
      emails: [{ value: "ada@example.test", types: ["work"] }],
      phones: [
        { value: "+82 10 0000 0000", types: ["private", "mobile"], label: "x" },
      ],
      addresses: [{ value: { street: "1 Main St", country: "USA" } }],
      organization: "Example Org",
      title: "Analyst",
      note: "Met at a conference",
      birthday: "1990-05-06",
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
        full: "Ada King Example",
        components: [
          { kind: "given", value: "Ada" },
          { kind: "given2", value: "King" },
          { kind: "surname", value: "Example" },
        ],
      },
      emails: { k1: { address: "ada@example.test", contexts: { work: true } } },
      phones: {
        k1: {
          number: "+82 10 0000 0000",
          contexts: { private: true },
          features: { mobile: true },
          label: "x",
        },
      },
      addresses: {
        k1: {
          components: [
            { kind: "name", value: "1 Main St" },
            { kind: "country", value: "USA" },
          ],
        },
      },
      organizations: { k1: { name: "Example Org" } },
      titles: { k1: { kind: "title", name: "Analyst" } },
      notes: { k1: { note: "Met at a conference" } },
      anniversaries: {
        k1: { kind: "birth", date: { year: 1990, month: 5, day: 6 } },
      },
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
  });

  test("a deletion is confirmed", async () => {
    env = await connected({ tools: ["pim_delete_contact"] });
    env.stalwart.jmap = answer({ "ContactCard/set": { destroyed: ["k1"] } });
    expect(
      (await env.call("pim_delete_contact", { contact_id: "k1" })).structured,
    ).toEqual({ deleted: "k1" });
  });
});
