import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { answer } from "../fixtures/answer.ts";
import { serveCalendars } from "../fixtures/caldav.ts";
import { captureLogs } from "../fixtures/log.ts";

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

  const creating = async (options: Parameters<typeof connected>[0] = {}) => {
    env = await connected({ tools: ["pim_create_event"], ...options });
    env.stalwart.jmap = answer({
      "CalendarEvent/set": { created: { new: { id: "ev9" } } },
    });
    const calendars = serveCalendars(env.stalwart);
    const create = () =>
      env.call("pim_create_event", {
        calendar_id: "c1",
        title: "Dentist",
        start: "2026-11-12T09:30:00",
        time_zone: "Asia/Seoul",
        duration: "PT1H",
      });
    return { calendars, create };
  };

  test("a new event gets the header that CalDAV clients need", async () => {
    const logs = captureLogs();
    const { calendars, create } = await creating({ logger: logs.logger });
    const { structured } = await create();
    expect(structured).toEqual({ event_id: "ev9", uid: expect.any(String) });
    expect([...calendars.files.values()]).toEqual([
      `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pim-mcp//EN\r\nBEGIN:VEVENT\r\nUID:${structured!.uid}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`,
    ]);
    await logs.flush();
    expect(logs.records).toContainEqual(
      expect.objectContaining({
        event: "upstream.write",
        methods: ["CalDAV/put"],
        confirmed: true,
        http_status: 204,
      }),
    );
  });

  test("a file that is already complete is left alone", async () => {
    const { calendars, create } = await creating();
    calendars.files.set(
      calendars.path,
      "BEGIN:VCALENDAR\r\nPRODID:x\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:entry\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
    );
    expect((await create()).structured).not.toHaveProperty("incomplete_file");
    expect(calendars.requests.join()).not.toContain("PUT");
  });

  test.each<[string, (state: ReturnType<typeof serveCalendars>) => void]>([
    ["another client changed the file", (state) => (state.etag = '"2"')],
    ["the event is in no calendar", (state) => (state.path = "/elsewhere")],
    [
      "CalDAV is not reachable",
      () => (env.stalwart.dav = () => new Response(null, { status: 502 })),
    ],
  ])("the event stays and the result says so when %s", async (_case, spoil) => {
    const { calendars, create } = await creating();
    spoil(calendars);
    expect((await create()).structured).toEqual({
      event_id: "ev9",
      uid: expect.any(String),
      incomplete_file: true,
    });
    expect(calendars.files.size).toBe(0);
    expect(methods()).toEqual(["CalendarEvent/set"]);
  });

  test("a call that ends while the file is completed names the event", async () => {
    const { create } = await creating({ timeoutMs: 300 });
    env.stalwart.dav = () => new Promise(() => {});
    expect((await create()).structured).toEqual({
      event_id: "ev9",
      uid: expect.any(String),
      incomplete_file: true,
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

  test("refuses a start that comes twice in the configured time zone", async () => {
    env = await connected({
      tools: ["pim_create_event"],
      timeZone: "America/New_York",
    });
    const { isError, content } = await env.client.callTool({
      name: "pim_create_event",
      arguments: {
        calendar_id: "c1",
        title: "x",
        start: "2030-11-03T01:30:00",
        duration: "PT1H",
      },
    });
    expect(isError).toBe(true);
    expect(JSON.stringify(content)).toContain("The clocks of time_zone change");
    expect(env.stalwart.jmapRequests).toHaveLength(0);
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

  const weekday = (day: string, nthOfPeriod?: number) => ({
    "@type": "NDay",
    day,
    ...(nthOfPeriod ? { nthOfPeriod } : {}),
  });
  const series = async (
    recurrence: object,
    fields: object = {},
    shown: object[] = [],
  ) => {
    env = await connected({ tools: ["pim_create_event"] });
    env.stalwart.jmap = answer({
      "CalendarEvent/set": { created: { new: { id: "ev9" } } },
      "CalendarEvent/get": { list: shown, notFound: [] },
    });
    serveCalendars(env.stalwart);
    return env.call("pim_create_event", {
      calendar_id: "c1",
      title: "Class",
      start: "2026-11-12T09:30:00",
      time_zone: "Asia/Seoul",
      duration: "PT1H",
      recurrence,
      ...fields,
    });
  };

  test.each<[string, object, object, string]>([
    [
      "weekly on named days until a date",
      {
        frequency: "weekly",
        interval: 2,
        by_day: ["th", "mo"],
        until: "2026-12-31",
      },
      { interval: 2, byDay: [weekday("th"), weekday("mo")], count: 7 },
      "2026-12-24",
    ],
    [
      "monthly on numbered weekdays",
      { frequency: "monthly", by_day: ["2th", "-1fr"], count: 6 },
      { byDay: [weekday("th", 2), weekday("fr", -1)], count: 6 },
      "2027-01-29",
    ],
    [
      "monthly on every weekday and a numbered one",
      { frequency: "monthly", by_day: ["th", "1fr"], count: 4 },
      {
        byDay: [1, 2, 3, 4, 5]
          .map((n) => weekday("th", n))
          .concat(weekday("fr", 1)),
        count: 4,
      },
      "2026-12-03",
    ],
    [
      "monthly on a day counted from the end",
      { frequency: "monthly", by_month_day: [-19], until: "2027-01-31" },
      { byMonthDay: [-19], count: 3 },
      "2027-01-13",
    ],
    ["yearly", { frequency: "yearly" }, { count: 131 }, "2156-11-12"],
    ["monthly", { frequency: "monthly" }, { count: 1561 }, "2156-11-12"],
    ["weekly", { frequency: "weekly" }, { count: 3000 }, "2084-05-04"],
    ["daily", { frequency: "daily" }, { count: 3000 }, "2035-01-28"],
  ])("a series has a count: %s", async (_case, recurrence, rule, last_date) => {
    const { structured } = await series(recurrence);
    expect(setArgs("CalendarEvent/set").create.new.recurrenceRule).toEqual({
      "@type": "RecurrenceRule",
      frequency: (recurrence as { frequency: string }).frequency,
      ...rule,
    });
    expect(structured).toMatchObject({
      event_id: "ev9",
      dates: (rule as { count: number }).count,
      last_date,
    });
  });

  test.each([
    { start: "2026-11-20T20:00:00" },
    { start: "2026-11-20T03:00:00", time_zone: "America/New_York" },
    { start: "2026-11-20T20:00:00", time_zone: "America/New_York" },
    {
      start: "2026-11-20T00:00:00",
      time_zone: undefined,
      all_day: true,
      duration: "P1D",
    },
  ])("until is the last date for %j", async (fields) => {
    const { structured } = await series(
      { frequency: "daily", until: "2026-11-22" },
      fields,
    );
    expect(structured).toMatchObject({ dates: 3, last_date: "2026-11-22" });
    const { recurrenceRule } = setArgs("CalendarEvent/set").create.new;
    expect(recurrenceRule.count).toBe(3);
    expect(recurrenceRule).not.toHaveProperty("until");
  });

  const newYork = (start: string) => ({ start, time_zone: "America/New_York" });
  test.each<[string, string, object, object, string?]>([
    [
      "a start on another weekday",
      "RECURRENCE_REFUSED",
      { frequency: "weekly", by_day: ["mo"] },
      {},
    ],
    [
      "a start on another numbered weekday",
      "RECURRENCE_REFUSED",
      { frequency: "monthly", by_day: ["3th"] },
      {},
    ],
    [
      "a start on another day of the month",
      "RECURRENCE_REFUSED",
      { frequency: "monthly", by_month_day: [-1] },
      {},
    ],
    [
      "a start after until",
      "RECURRENCE_REFUSED",
      { frequency: "daily", until: "2026-11-11" },
      {},
    ],
    [
      "more dates than Stalwart shows",
      "RECURRENCE_TOO_LONG",
      { frequency: "daily", until: "2035-01-29" },
      {},
    ],
    [
      "a longer time than Stalwart can store",
      "RECURRENCE_TOO_LONG",
      { frequency: "yearly", count: 132 },
      {},
    ],
    [
      "an until that stands for never",
      "RECURRENCE_TOO_LONG",
      { frequency: "yearly", until: "9999-12-31" },
      {},
    ],
    [
      "an end that the clocks skip",
      "CLOCK_CHANGE_REFUSED",
      { frequency: "daily", count: 3 },
      newYork("2027-03-13T01:30:00"),
      "2027-03-14",
    ],
    [
      "a start that the clocks repeat",
      "CLOCK_CHANGE_REFUSED",
      { frequency: "weekly" },
      newYork("2027-10-31T01:30:00"),
      "2027-11-07",
    ],
  ])("refuses %s", async (_case, code, recurrence, fields, date) => {
    const { error } = await series(recurrence, fields);
    expect(error).toMatchObject({
      code,
      ...(date ? { details: { date } } : {}),
    });
    expect(methods()).not.toContain("CalendarEvent/set");
  });

  test("a series that ends before the clocks change is written", async () => {
    const { structured } = await series(
      { frequency: "daily", until: "2027-03-13" },
      newYork("2027-03-12T01:30:00"),
    );
    expect(structured).toMatchObject({ dates: 2 });
  });

  test("looks for the last date and says when it is not there", async () => {
    const recurrence = { frequency: "daily", count: 3 };
    const shown = {
      id: "o3",
      baseEventId: "ev9",
      start: "2026-11-14T09:30:00",
    };
    for (const [found, confirmed] of [
      [shown, true],
      [{ ...shown, baseEventId: "ev8" }, false],
      [{ ...shown, start: "2026-11-13T09:30:00" }, false],
    ] as const) {
      const { structured } = await series(recurrence, {}, [found]);
      expect(structured).toEqual({
        event_id: "ev9",
        uid: expect.any(String),
        dates: 3,
        last_date: "2026-11-14",
        ...(confirmed ? {} : { unconfirmed_dates: true }),
      });
      expect(setArgs("CalendarEvent/query")).toMatchObject({
        filter: {
          conditions: [
            { after: "2026-11-13T09:30:00Z" },
            { before: "2026-11-15T09:30:00Z" },
          ],
        },
        expandRecurrences: true,
      });
      await env.stop();
    }
  });

  test("a series stays created when the look at it fails", async () => {
    env = await connected({ tools: ["pim_create_event"] });
    env.stalwart.jmap = (calls) =>
      calls[0]![0] === "CalendarEvent/set"
        ? [["CalendarEvent/set", { created: { new: { id: "ev9" } } }, "c0"]]
        : new Response(null, { status: 503 });
    const { structured } = await env.call("pim_create_event", {
      calendar_id: "c1",
      title: "Class",
      start: "2026-11-12T09:30:00",
      time_zone: "Asia/Seoul",
      duration: "PT1H",
      recurrence: { frequency: "daily", count: 3 },
    });
    expect(structured).toMatchObject({
      event_id: "ev9",
      unconfirmed_dates: true,
    });
  });

  test("a call that ends during that look names what was written", async () => {
    env = await connected({
      tools: ["pim_create_event", "pim_update_event"],
      timeoutMs: 300,
    });
    const recurrenceRule = { frequency: "weekly" };
    const replies = answer({
      "CalendarEvent/get": {
        list: [{ ...stored, recurrenceRule }],
        notFound: [],
      },
      "CalendarEvent/set": {
        created: { new: { id: "ev9" } },
        updated: { ev1: null },
      },
    });
    env.stalwart.jmap = (calls) =>
      calls[0]![0] === "CalendarEvent/query"
        ? new Promise(() => {})
        : replies(calls);
    serveCalendars(env.stalwart);
    const recurrence = { frequency: "daily", count: 3 };
    const { structured: made } = await env.call("pim_create_event", {
      calendar_id: "c1",
      title: "Class",
      start: "2026-11-12T09:30:00",
      time_zone: "Asia/Seoul",
      duration: "PT1H",
      recurrence,
    });
    expect(made).toEqual({
      event_id: "ev9",
      uid: expect.any(String),
      dates: 3,
      last_date: "2026-11-14",
      unconfirmed_dates: true,
    });
    const { structured: changed } = await env.call("pim_update_event", {
      event_id: "ev1",
      recurrence,
    });
    expect(changed).toEqual({
      event_id: "ev1",
      dates: 3,
      last_date: "2026-11-14",
      unconfirmed_dates: true,
      replaced_recurrence_rule: recurrenceRule,
    });
  });

  const alarm = (...properties: unknown[][]) => ({
    iCalendar: { name: "valarm", properties },
  });
  const text = ["description", {}, "text", "Reminder"];
  const screen = (offset: string) => ({
    "@type": "Alert",
    action: "display",
    trigger: { "@type": "OffsetTrigger", offset },
    ...alarm(text),
  });
  const atStart = (type: string, parameters: object = {}) => ({
    "@type": "Alert",
    action: "display",
    ...alarm(["trigger", parameters, type, "PT0S"], text),
  });
  const mailed = { ...screen("-PT15M"), action: "email" };

  test("creates reminders for the screen only", async () => {
    env = await connected({ tools: ["pim_create_event"] });
    env.stalwart.jmap = answer({
      "CalendarEvent/set": { created: { new: { id: "ev9" } } },
    });
    await env.call("pim_create_event", {
      calendar_id: "c1",
      title: "write to me@email.example",
      start: "2026-11-12T09:30:00",
      time_zone: "Asia/Seoul",
      duration: "PT1H",
      reminders: [15, 0],
    });
    const { alerts } = setArgs("CalendarEvent/set").create.new;
    expect(Object.values(alerts)).toEqual([
      screen("-PT15M"),
      atStart("duration"),
    ]);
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
      { recurrence: { frequency: "daily" } },
      { recurrence: null },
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
        reminders: [5],
      }),
    ).toBeUndefined();
  });

  test("replaces the rule, keeps its first weekday and returns the old one", async () => {
    const recurrenceRule = {
      frequency: "weekly",
      firstDayOfWeek: "su",
      bySetPosition: [1],
    };
    await writing({ ...stored, recurrenceRule });
    const event_id = "ev1";
    expect(
      (
        await env.call("pim_update_event", {
          event_id,
          recurrence: {
            frequency: "weekly",
            interval: 2,
            by_day: ["th", "su"],
            count: 4,
          },
        })
      ).structured,
    ).toMatchObject({
      event_id,
      dates: 4,
      last_date: "2026-12-06",
      replaced_recurrence_rule: recurrenceRule,
    });
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
      recurrenceRule: {
        "@type": "RecurrenceRule",
        frequency: "weekly",
        interval: 2,
        byDay: [weekday("th"), weekday("su")],
        count: 4,
        firstDayOfWeek: "su",
      },
    });
    env.stalwart.jmapRequests.length = 0;
    await env.call("pim_update_event", { event_id, recurrence: null });
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
      recurrenceRule: null,
    });
  });

  const thursdays = { frequency: "weekly", byDay: [{ day: "th" }], count: 3 };
  const nextDay = { start: "2026-11-13T09:30:00" };
  const later = { start: "2026-11-12T11:30:00" };
  const daily = (more: object) => ({
    recurrenceRule: { frequency: "daily", ...more },
  });
  const night = { timeZone: "America/New_York", start: "2027-03-12T00:15:00" };
  const longer = { duration: "PT2H" };
  test.each<[string, object, object, string?]>([
    ["another hour", { recurrenceRule: thursdays }, later],
    [
      "another day",
      { recurrenceRule: thursdays },
      nextDay,
      "RECURRENCE_REFUSED",
    ],
    [
      "another day and a rule that fits",
      { recurrenceRule: thursdays },
      { ...nextDay, recurrence: { frequency: "weekly", by_day: ["fr"] } },
    ],
    [
      "a rule that names another day",
      {},
      { recurrence: { frequency: "weekly", by_day: ["fr"] } },
      "RECURRENCE_REFUSED",
    ],
    [
      "another hour of a series without an end",
      daily({}),
      later,
      "RECURRENCE_REFUSED",
    ],
    [
      "another hour of a series with a last moment",
      daily({ until: "2026-11-20T23:59:59" }),
      later,
      "RECURRENCE_REFUSED",
    ],
    [
      "another hour of a rule with parts that the input lacks",
      daily({ count: 3, byHour: [9] }),
      later,
      "RECURRENCE_REFUSED",
    ],
    [
      "only the title of such a series",
      daily({ byHour: [9] }),
      { title: "Moved" },
    ],
    [
      "the title when Stalwart would lose the end",
      {
        timeZone: "America/New_York",
        ...daily({ until: "2030-11-03T01:30:00" }),
      },
      { title: "Moved" },
      "RECURRENCE_REFUSED",
    ],
    [
      "another hour in a time zone that only the other client knows",
      { timeZone: "Office Time", recurrenceRule: thursdays },
      later,
    ],
    [
      "a time zone whose clocks skip a start",
      { start: "2027-03-12T02:30:00", ...daily({ count: 5 }) },
      { time_zone: "America/New_York" },
      "CLOCK_CHANGE_REFUSED",
    ],
    [
      "a duration that ends when the clocks change",
      { ...night, ...daily({}) },
      longer,
      "CLOCK_CHANGE_REFUSED",
    ],
    [
      "such a duration where no date is on that night",
      {
        ...night,
        recurrenceRule: { frequency: "weekly", byDay: [{ day: "fr" }] },
      },
      longer,
    ],
    [
      "such a duration of a series that ends before that night",
      { ...night, ...daily({ until: "2027-03-13T23:59:59" }) },
      longer,
    ],
    [
      "such a duration under a rule that the input lacks",
      { ...night, ...daily({ bySetPosition: [1] }) },
      longer,
      "CLOCK_CHANGE_REFUSED",
    ],
    [
      "such a duration when that date was cancelled",
      {
        ...night,
        ...daily({ count: 4 }),
        recurrenceOverrides: { "2027-03-14T00:15:00": { excluded: true } },
      },
      longer,
    ],
    [
      "such a duration when another date was cancelled",
      {
        ...night,
        ...daily({ count: 4 }),
        recurrenceOverrides: { "2027-03-13T00:15:00": { excluded: true } },
      },
      longer,
      "CLOCK_CHANGE_REFUSED",
    ],
    ...[
      { byHour: [0, 13] },
      { byMinute: [15, 45] },
      { frequency: "hourly" },
    ].map((rule): [string, object, object, string] => [
      `a duration of dates at other times: ${JSON.stringify(rule)}`,
      { ...night, ...daily({ count: 4, ...rule }) },
      longer,
      "RECURRENCE_REFUSED",
    ]),
    [
      "the title of a series on that night",
      { ...night, ...daily({}), ...longer },
      { title: "Moved" },
    ],
  ])("a changed series fits: %s", async (_case, fields, change, code) => {
    await writing({ ...stored, ...fields });
    const error = await refusal("pim_update_event", {
      event_id: "ev1",
      ...change,
    });
    expect(error?.code).toBe(code);
    expect(methods().includes("CalendarEvent/set")).toBe(!code);
  });

  test("an all-day series stays writable after its first change", async () => {
    await writing({
      ...stored,
      uid: "a&b",
      start: "2030-06-11T00:00:00",
      duration: "P1D",
      timeZone: null,
      recurrenceRule: { frequency: "daily", until: "2030-06-30T00:00:00" },
      iCalendar: {
        name: "vevent",
        convertedProperties: {
          start: date,
          duration: { ...date, name: "dtend" },
        },
      },
    });
    serveCalendars(env.stalwart).stored = { uid: "a&b", "@type": "Event" };
    expect(
      await refusal("pim_update_event", { event_id: "ev1", title: "Leave" }),
    ).toBeUndefined();
  });

  test("a moved series keeps its rule and names its last date", async () => {
    await writing({ ...stored, recurrenceRule: thursdays });
    const { structured } = await env.call("pim_update_event", {
      event_id: "ev1",
      ...later,
    });
    expect(structured).toMatchObject({ dates: 3, last_date: "2026-11-26" });
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual(later);
  });

  test.each(["dtstart", "dtend"])(
    "replaces a %s that only the calendar file has",
    async (name) => {
      const sorted = ["x-sort-order", {}, "unknown", "12"];
      const line = [name, { tzid: "x" }, "unknown", "20301103T013000"];
      await writing({
        ...stored,
        iCalendar: { name: "vevent", properties: [line, sorted] },
      });
      const event_id = "ev1";
      const start = "2030-11-05T08:00:00";
      const time_zone = "Asia/Seoul";
      for (const change of [
        { start },
        { duration: "PT2H" },
        { start, duration: "PT2H" },
        { start, time_zone },
        { start, duration: "PT2H", all_day: false },
      ]) {
        const error = await refusal("pim_update_event", {
          event_id,
          ...change,
        });
        expect(error?.code).toBe("TIME_REFUSED");
        expect(error?.message).toContain("start, duration and time_zone");
      }
      expect(methods()).not.toContain("CalendarEvent/set");
      await env.call("pim_update_event", {
        event_id,
        start,
        duration: "PT2H",
        time_zone,
      });
      expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
        start,
        duration: "PT2H",
        timeZone: time_zone,
        "iCalendar/properties": [sorted],
      });
      env.stalwart.jmapRequests.length = 0;
      await env.call("pim_update_event", { event_id, title: "Moved" });
      expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
        title: "Moved",
      });
      for (const [times, sent] of [
        [{ start, duration: "PT2H", time_zone: null }, { timeZone: null }],
        [
          { start: "2030-11-05T00:00:00", duration: "P1D", all_day: true },
          { timeZone: null, showWithoutTime: true },
        ],
      ] as const) {
        env.stalwart.jmapRequests.length = 0;
        await env.call("pim_update_event", { event_id, ...times });
        expect(setArgs("CalendarEvent/set").update.ev1).toMatchObject({
          ...sent,
          "iCalendar/properties": [sorted],
        });
      }
    },
  );

  const dtend = {
    name: "vevent",
    convertedProperties: { duration: { name: "dtend" } },
  };
  const party = {
    start: "2030-11-02T09:00:00",
    timeZone: "America/New_York",
    duration: "PT17H30M",
    iCalendar: dtend,
  };
  test.each<[string, object, object, boolean]>([
    ["the title of an end that comes twice", party, { title: "Moved" }, false],
    [
      "the title of a length",
      { ...party, iCalendar: {} },
      { title: "x" },
      true,
    ],
    [
      "such an end in another time zone",
      {
        ...party,
        start: "2030-11-02T13:00:00",
        timeZone: "Etc/UTC",
        endTimeZone: "America/New_York",
      },
      { title: "Moved" },
      false,
    ],
    ["a duration beside it", party, { duration: "PT19H" }, true],
    [
      "the same end in UTC",
      party,
      { start: "2030-11-02T13:00:00", time_zone: "Etc/UTC" },
      true,
    ],
    [
      "a duration that leads to it",
      { ...party, duration: "PT1H" },
      { duration: "PT17H30M" },
      false,
    ],
  ])(
    "keeps the end that a file names: %s",
    async (_case, fields, change, fits) => {
      await writing({ ...stored, ...fields });
      const error = await refusal("pim_update_event", {
        event_id: "ev1",
        ...change,
      });
      expect(error?.code).toBe(fits ? undefined : "TIME_REFUSED");
      expect(methods().includes("CalendarEvent/set")).toBe(fits);
    },
  );

  const nightBefore = {
    start: "2030-11-02T01:30:00",
    timeZone: "America/New_York",
  };
  test.each<[string, object, object, boolean]>([
    [
      "to a start that comes twice",
      nightBefore,
      { start: "2030-11-03T01:30:00" },
      false,
    ],
    [
      "to a start that is skipped",
      nightBefore,
      { start: "2030-03-10T02:30:00" },
      false,
    ],
    ["to an end that comes twice", nightBefore, { duration: "P1D" }, false],
    [
      "into a time zone that skips the start",
      { start: "2030-03-10T02:30:00" },
      { time_zone: "America/New_York" },
      false,
    ],
    [
      "without a start that Stalwart can read",
      { ...nightBefore, start: undefined },
      { time_zone: "Etc/UTC" },
      false,
    ],
    [
      "in its title only",
      { ...nightBefore, start: undefined },
      { title: "Moved" },
      true,
    ],
    ["past that night", nightBefore, { duration: "P1DT3H" }, true],
    [
      "to the same night in UTC",
      nightBefore,
      { start: "2030-11-03T05:30:00", time_zone: "Etc/UTC" },
      true,
    ],
    [
      "in a time zone that only Stalwart knows",
      { timeZone: "Custom/Office" },
      { duration: "PT2H" },
      true,
    ],
  ])("moves an event %s", async (_case, fields, change, fits) => {
    await writing({ ...stored, ...fields });
    const error = await refusal("pim_update_event", {
      event_id: "ev1",
      ...change,
    });
    expect(error?.code).toBe(fits ? undefined : "TIME_REFUSED");
    expect(methods().includes("CalendarEvent/set")).toBe(fits);
  });

  test("reminders replace their own kind and leave the others", async () => {
    const audio = {
      "@type": "Alert",
      trigger: { "@type": "OffsetTrigger", offset: "-PT15M" },
      iCalendar: {
        name: "valarm",
        properties: [["action", {}, "unknown", "AUDIO"]],
      },
    };
    await writing({
      ...stored,
      alerts: {
        k1: screen("-PT15M"),
        "a/b": screen("-PT1H"),
        k3: atStart("unknown"),
        k4: audio,
      },
    });
    const { structured } = await env.call("pim_update_event", {
      event_id: "ev1",
      reminders: [15, 30],
    });
    expect(structured).toEqual({
      event_id: "ev1",
      other_reminders: [
        {
          action: "audio",
          minutes_before_start: 15,
          trigger: audio.trigger,
        },
      ],
    });
    const patch = setArgs("CalendarEvent/set").update.ev1;
    expect(patch).toMatchObject({ "alerts/a~1b": null, "alerts/k3": null });
    const added = Object.keys(patch).filter((key) => patch[key] !== null);
    expect(added).toHaveLength(1);
    expect(added[0]).toMatch(/^alerts\/[^/]+$/);
    expect(patch[added[0]!]).toEqual(screen("-PT30M"));
    expect(Object.keys(patch)).toHaveLength(3);
  });

  test("reminders that do more than appear once stay and are named", async () => {
    const more = (...properties: unknown[][]) => ({
      ...screen("-PT15M"),
      ...alarm(text, ...properties),
    });
    await writing({
      ...stored,
      alerts: {
        k1: more(
          ["repeat", {}, "unknown", 2],
          ["duration", {}, "unknown", "PT5M"],
        ),
        k2: atStart("unknown", { related: "END" }),
        k3: more(["x-wr-alarmuid", {}, "unknown", "synthetic"]),
        k4: atStart("unknown", { related: "START" }),
        k5: { ...screen("-PT15M"), relatedTo: {} },
        k6: {
          ...screen("-PT15M"),
          iCalendar: { name: "valarm", properties: [text], components: [] },
        },
      },
    });
    const { structured } = await env.call("pim_update_event", {
      event_id: "ev1",
      reminders: [],
    });
    expect(structured!.other_reminders).toEqual([
      {
        action: "display",
        minutes_before_start: 15,
        trigger: screen("-PT15M").trigger,
        other_properties: ["repeat: 2", "duration: PT5M"],
      },
      {
        action: "display",
        minutes_before_start: null,
        trigger: {
          "@type": "OffsetTrigger",
          offset: "PT0S",
          relativeTo: "end",
        },
      },
      {
        action: "display",
        minutes_before_start: 15,
        trigger: screen("-PT15M").trigger,
        other_properties: ["relatedTo"],
      },
      {
        action: "display",
        minutes_before_start: 15,
        trigger: screen("-PT15M").trigger,
        other_properties: ["iCalendar"],
      },
    ]);
    expect(setArgs("CalendarEvent/set").update.ev1).toEqual({
      "alerts/k3": null,
      "alerts/k4": null,
    });
  });

  test("the first reminder of an event sets the whole list", async () => {
    await writing(stored);
    await env.call("pim_update_event", { event_id: "ev1", reminders: [15] });
    const { alerts } = setArgs("CalendarEvent/set").update.ev1;
    expect(Object.values(alerts)).toEqual([screen("-PT15M")]);
  });

  test.each<[string, object]>([
    ["an email reminder", { alerts: { k1: screen("-PT5M"), k2: mailed } }],
    [
      "a reminder that Stalwart mails for its text",
      {
        alerts: {
          k1: {
            ...screen("-PT5M"),
            iCalendar: {
              name: "valarm",
              properties: [
                ["description", {}, "unknown", "write to me@email.example"],
              ],
            },
          },
        },
      },
    ],
  ])("does not reschedule an event with %s", async (_case, fields) => {
    await writing({ ...stored, ...fields });
    const event_id = "ev1";
    for (const change of [
      { start: "2026-11-12T10:30:00" },
      { duration: "PT2H" },
      { time_zone: "Europe/Paris" },
      { all_day: false },
      { recurrence: { frequency: "daily" } },
      { recurrence: null },
      { reminders: [] },
    ])
      expect(
        (await refusal("pim_update_event", { event_id, ...change }))?.code,
      ).toBe("EMAIL_REMINDER_REFUSED");
    expect(methods()).not.toContain("CalendarEvent/set");
    expect(
      await refusal("pim_update_event", { event_id, title: "Moved" }),
    ).toBeUndefined();
    expect(await refusal("pim_delete_event", { event_id })).toBeUndefined();
  });

  test("an email reminder of one date counts for the series", async () => {
    await writing({
      ...stored,
      recurrenceRule: { frequency: "weekly" },
      recurrenceOverrides: {
        "2026-11-19T09:30:00": { title: "Late", alerts: { k1: mailed } },
      },
    });
    expect(
      (await refusal("pim_update_event", { event_id: "ev1", reminders: [5] }))
        ?.code,
    ).toBe("EMAIL_REMINDER_REFUSED");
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
        { recurrence: { frequency: "weekly" } },
        { recurrence: null },
      ]) {
        env.stalwart.jmapRequests.length = 0;
        expect(
          (await refusal("pim_update_event", { event_id, ...change }))?.code,
        ).toBe(fits ? undefined : "EXCEPTIONS_REFUSED");
        expect(methods().includes("CalendarEvent/set")).toBe(fits);
      }
    },
  );

  test.each([
    ["America/Los_Angeles", "RECURRENCE_REFUSED"],
    ["America/New_York", undefined],
  ])("a flight that ends in %s", async (endTimeZone, code) => {
    await writing({
      ...stored,
      timeZone: "America/New_York",
      duration: "PT6H",
      endTimeZone,
    });
    const error = await refusal("pim_update_event", {
      event_id: "ev1",
      recurrence: { frequency: "weekly", count: 2 },
    });
    expect(error?.code).toBe(code);
    if (code) expect(error?.message).toContain("another time zone");
    expect(methods().includes("CalendarEvent/set")).toBe(!code);
  });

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
