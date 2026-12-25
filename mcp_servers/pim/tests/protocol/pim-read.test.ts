import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { answer } from "../fixtures/answer.ts";

let env: Connected;
beforeEach(async () => {
  env = await connected();
});
afterEach(() => env.stop());
const sent = (index = 0) => env.stalwart.jmapRequests[index]!;

const event = {
  "@type": "Event",
  id: "ev1",
  baseEventId: "ev1",
  calendarIds: { c1: true },
  title: "Dentist",
  start: "2026-11-12T09:30:00",
  timeZone: "Asia/Seoul",
  duration: "PT1H",
  showWithoutTime: false,
  status: "confirmed",
  locations: { l1: { "@type": "Location", name: "Clinic" } },
};

describe("calendars", () => {
  test("pim_list_calendars", async () => {
    env.stalwart.jmap = answer({
      "Calendar/get": {
        list: [
          {
            id: "c1",
            name: "Personal",
            description: null,
            color: "#3366ff",
            isDefault: true,
            sortOrder: 0,
          },
        ],
      },
    });
    expect((await env.call("pim_list_calendars")).structured).toEqual({
      items: [
        {
          calendar_id: "c1",
          name: "Personal",
          description: null,
          color: "#3366ff",
          is_default: true,
        },
      ],
    });
    expect(sent().using).toContain("urn:ietf:params:jmap:calendars");
  });

  test("pim_search_events expands recurrences inside the range", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/query": { ids: ["ev1"], position: 0, total: 1 },
      "CalendarEvent/get": { list: [event], notFound: [] },
    });
    const result = await env.call("pim_search_events", {
      after: "2026-11-10T00:00:00Z",
      before: "2026-11-17T00:00:00+09:00",
      time_zone: "asia/seoul",
      calendar_id: "c1",
      text: "dent",
    });
    expect(result.structured).toEqual({
      items: [
        {
          event_id: "ev1",
          base_event_id: null,
          calendar_ids: ["c1"],
          title: "Dentist",
          start: "2026-11-12T09:30:00",
          time_zone: "Asia/Seoul",
          duration: "PT1H",
          all_day: false,
          utc_start: "2026-11-12T00:30:00Z",
          utc_end: "2026-11-12T01:30:00Z",
          status: "confirmed",
          locations: ["Clinic"],
          participant_count: 0,
        },
      ],
      total: 1,
      next_cursor: null,
    });
    const [, args] = sent().calls[0]!;
    expect(args).toMatchObject({
      filter: {
        operator: "AND",
        conditions: [
          { after: "2026-11-08T21:00:00Z" },
          { before: "2026-11-17T05:00:00Z" },
          { inCalendar: "c1" },
          { text: "dent" },
        ],
      },
      expandRecurrences: true,
      sort: [{ property: "start", isAscending: true }],
    });
    for (const [, args] of sent().calls)
      expect(args).not.toHaveProperty("timeZone");
  });

  const date = { parameters: { value: "DATE" } };
  const dated = {
    showWithoutTime: true,
    iCalendar: { convertedProperties: { start: date } },
  };
  const endInFile = {
    iCalendar: { convertedProperties: { duration: { name: "dtend" } } },
  };
  const seen = async (
    occurrences: Record<string, unknown>[],
    series: object,
    [after, before, time_zone]: readonly [string, string, string | undefined],
  ) => {
    const list = occurrences.map((one, index) => ({
      ...event,
      id: `occ${index + 1}`,
      timeZone: "Etc/UTC",
      ...one,
    }));
    const stored = { ...event, timeZone: "Etc/UTC", ...series };
    env.stalwart.jmap = (calls) =>
      calls.map(([name, , id]) => [
        name,
        name === "CalendarEvent/query"
          ? { ids: list.map((one) => one.id), position: 0, total: list.length }
          : { list: id === "c1" ? list : [stored], notFound: [] },
        id,
      ]);
    const { structured } = await env.call("pim_search_events", {
      after,
      before,
      time_zone,
    });
    return structured!.items as Record<string, unknown>[];
  };
  test("pim_search_events takes the time zone of the person from the setting", async () => {
    await env.stop();
    env = await connected({ timeZone: "Asia/Seoul" });
    const day = { start: "2026-11-12T00:00:00", duration: "P1D" };
    const search = async (time_zone?: string) => {
      const items = await seen([day], { showWithoutTime: true }, [
        "2026-11-12T08:00:00+09:00",
        "2026-11-12T08:30:00+09:00",
        time_zone,
      ]);
      return items.map(({ utc_start }) => utc_start);
    };
    expect(await search()).toEqual(["2026-11-11T15:00:00Z"]);
    expect(await search("America/New_York")).toEqual([]);

    const range = {
      after: "2026-11-12T00:00:00Z",
      before: "2026-11-13T00:00:00Z",
    };
    env.stalwart.jmap = answer({
      "CalendarEvent/query": { ids: ["ev1"], position: 0, total: 2 },
      "CalendarEvent/get": { list: [event], notFound: [] },
    });
    const { structured } = await env.call("pim_search_events", range);
    const cursor = structured!.next_cursor;
    const next = (time_zone: string) =>
      env.call("pim_search_events", { ...range, time_zone, cursor });
    expect((await next("Asia/Seoul")).isError).toBe(false);
    expect((await next("Etc/UTC")).error?.code).toBe("CURSOR_INVALID");
  });

  test("the description of pim_search_events names the configured time zone", async () => {
    const described = async () =>
      (await env.client.listTools()).tools.find(
        ({ name }) => name === "pim_search_events",
      )!.description;
    expect(await described()).toContain("so it is required");
    await env.stop();
    env = await connected({ timeZone: "Asia/Seoul" });
    expect(await described()).toContain("which is Asia/Seoul");
    expect(await described()).not.toContain("so it is required");
  });

  const seoul = (from: string, to: string) =>
    [
      `2026-11-12T${from}+09:00`,
      `2026-11-12T${to}+09:00`,
      "Asia/Seoul",
    ] as const;
  const newYork = (from: string, to: string) =>
    [`${from}:00-05:00`, `${to}:00-05:00`, "America/New_York"] as const;
  const newYorkZone = { timeZone: "America/New_York" };

  test.each<
    [
      string,
      Record<string, unknown>,
      object,
      readonly [string, string, string],
      readonly [string, string, string],
      object,
    ]
  >([
    [
      "an all-day event has the day of the person",
      { start: "2026-11-12T00:00:00", duration: "P1D" },
      { ...dated, timeZone: null },
      seoul("08:00:00", "08:30:00"),
      ["2026-11-12T15:00:00Z", "2026-11-12T16:00:00Z", "Asia/Seoul"],
      {
        all_day: true,
        time_zone: null,
        utc_start: "2026-11-11T15:00:00Z",
        utc_end: "2026-11-12T15:00:00Z",
      },
    ],
    [
      "an all-day event that changed over JMAP is still one",
      { start: "2026-11-12T00:00:00", duration: "P1D" },
      { iCalendar: dated.iCalendar, timeZone: null },
      seoul("23:59:00", "23:59:30"),
      ["2026-11-11T14:00:00Z", "2026-11-11T15:00:00Z", "Asia/Seoul"],
      { all_day: true, time_zone: null },
    ],
    [
      "a midnight that the clocks skip begins the day late",
      { start: "2027-09-05T00:00:00", duration: "P1D" },
      { ...dated, timeZone: null },
      ["2027-09-05T04:00:00Z", "2027-09-05T04:10:00Z", "America/Santiago"],
      ["2027-09-05T03:00:00Z", "2027-09-05T04:00:00Z", "America/Santiago"],
      { utc_start: "2027-09-05T04:00:00Z", utc_end: "2027-09-06T03:00:00Z" },
    ],
    [
      "an event in UTC stays there",
      { start: "2026-11-12T09:00:00" },
      {},
      seoul("18:00:00", "18:30:00"),
      seoul("09:00:00", "09:30:00"),
      { time_zone: "Etc/UTC", utc_start: "2026-11-12T09:00:00Z" },
    ],
    [
      "an event without a time zone is where the person is",
      { start: "2026-11-12T09:00:00" },
      { timeZone: null },
      seoul("09:00:00", "09:30:00"),
      seoul("18:00:00", "18:30:00"),
      {
        all_day: false,
        time_zone: null,
        utc_start: "2026-11-12T00:00:00Z",
      },
    ],
    [
      "a flight lasts as long as the stored event",
      {
        start: "2030-01-09T06:00:00",
        timeZone: "America/Los_Angeles",
        duration: "PT3H",
      },
      { ...newYorkZone, duration: "PT6H" },
      newYork("2030-01-09T14:00", "2030-01-09T14:30"),
      newYork("2030-01-09T15:00", "2030-01-09T15:30"),
      {
        duration: "PT6H",
        utc_start: "2030-01-09T14:00:00Z",
        utc_end: "2030-01-09T20:00:00Z",
      },
    ],
    [
      "hours are exact on a night when the clocks change",
      { start: "2030-03-10T00:30:00", ...newYorkZone, duration: "PT2H" },
      { ...newYorkZone, duration: "PT3H" },
      newYork("2030-03-10T03:00", "2030-03-10T03:20"),
      newYork("2030-03-10T03:30", "2030-03-10T04:00"),
      { duration: "PT3H", utc_end: "2030-03-10T08:30:00Z" },
    ],
    [
      "an event without a length is at its moment",
      { start: "2026-11-12T10:00:00", duration: "PT0S" },
      { duration: "PT0S" },
      ["2026-11-12T10:00:00Z", "2026-11-12T10:30:00Z", "Asia/Seoul"],
      ["2026-11-12T10:00:01Z", "2026-11-12T10:30:00Z", "Asia/Seoul"],
      { duration: "PT0S", utc_end: "2026-11-12T10:00:00Z" },
    ],
    [
      "a changed date has its own duration",
      { start: "2030-01-09T11:00:00", ...newYorkZone },
      {
        ...newYorkZone,
        duration: "PT4H",
        recurrenceOverrides: {
          "2030-01-08T09:00:00": { excluded: true },
          "2030-01-09T09:00:00": {
            start: "2030-01-09T11:00:00",
            duration: "PT1H",
          },
        },
      },
      newYork("2030-01-09T11:30", "2030-01-09T12:00"),
      newYork("2030-01-09T12:00", "2030-01-09T13:00"),
      { duration: "PT1H" },
    ],
    [
      "a changed date in another time zone, which Stalwart does not name, has its own duration",
      { start: "2030-01-10T08:00:00", ...newYorkZone, duration: "PT3H" },
      {
        timeZone: "Asia/Seoul",
        recurrenceOverrides: {
          "2030-01-10T14:00:00": {
            start: "2030-01-10T08:00:00",
            duration: "PT3H",
          },
        },
      },
      newYork("2030-01-10T10:30", "2030-01-10T10:45"),
      newYork("2030-01-10T11:00", "2030-01-10T11:30"),
      { duration: "PT3H", time_zone: "America/New_York" },
    ],
    [
      "a changed date in UTC that Stalwart shows in the zone of its series",
      {
        start: "2030-01-10T21:00:00",
        timeZone: "Asia/Seoul",
        duration: "PT3H",
      },
      {
        timeZone: "Asia/Seoul",
        recurrenceOverrides: {
          "2030-01-10T14:00:00": {
            start: "2030-01-10T12:00:00",
            duration: "PT3H",
          },
        },
      },
      ["2030-01-10T14:30:00Z", "2030-01-10T14:45:00Z", "Asia/Seoul"],
      ["2030-01-10T15:00:00Z", "2030-01-10T15:30:00Z", "Asia/Seoul"],
      { duration: "PT3H", utc_end: "2030-01-10T15:00:00Z" },
    ],
    [
      "a changed date without an end is over when Stalwart ends it",
      {
        start: "2030-01-10T21:00:00",
        timeZone: "Asia/Seoul",
        duration: "PT2H59M59S",
      },
      {
        timeZone: "Asia/Seoul",
        recurrenceOverrides: {
          "2030-01-10T14:00:00": { start: "2030-01-10T21:00:00" },
        },
      },
      ["2030-01-10T14:30:00Z", "2030-01-10T14:45:00Z", "Asia/Seoul"],
      ["2030-01-10T15:00:00Z", "2030-01-10T15:30:00Z", "Asia/Seoul"],
      { duration: "PT2H59M59S" },
    ],
    [
      "a date that alone is all-day has the day of the person",
      { start: "2026-11-12T00:00:00", duration: "P1D" },
      {
        recurrenceOverrides: {
          "2026-11-12T09:00:00": {
            start: "2026-11-12T00:00:00",
            duration: "P1D",
            showWithoutTime: true,
          },
        },
      },
      seoul("08:00:00", "08:30:00"),
      ["2026-11-12T23:00:00Z", "2026-11-12T23:30:00Z", "Asia/Seoul"],
      {
        all_day: true,
        time_zone: null,
        duration: "P1D",
        utc_start: "2026-11-11T15:00:00Z",
        utc_end: "2026-11-12T15:00:00Z",
      },
    ],
    [
      "a date that alone is all-day leaves the time zone of its series",
      { start: "2026-11-11T19:00:00", ...newYorkZone, duration: "P1D" },
      {
        ...newYorkZone,
        recurrenceOverrides: {
          "2026-11-12T09:00:00": {
            start: "2026-11-12T00:00:00",
            duration: "P1DT5H",
            iCalendar: {
              convertedProperties: {
                start: date,
                duration: { ...date, name: "dtend" },
              },
            },
          },
        },
      },
      newYork("2026-11-12T23:00", "2026-11-12T23:30"),
      newYork("2026-11-11T23:00", "2026-11-12T00:00"),
      {
        start: "2026-11-12T00:00:00",
        all_day: true,
        time_zone: null,
        duration: "P1D",
      },
    ],
    [
      "two days of a series in Seoul stay two days",
      { start: "2026-11-12T09:00:00", timeZone: "Asia/Seoul", duration: "P2D" },
      {
        timeZone: "Asia/Seoul",
        recurrenceOverrides: {
          "2026-11-12T14:00:00": {
            ...endInFile,
            start: "2026-11-12T00:00:00",
            duration: "P1DT15H",
            showWithoutTime: true,
          },
        },
      },
      seoul("08:00:00", "08:30:00"),
      ["2026-11-13T15:00:00Z", "2026-11-13T15:30:00Z", "Asia/Seoul"],
      {
        start: "2026-11-12T00:00:00",
        all_day: true,
        duration: "P2D",
        utc_end: "2026-11-13T15:00:00Z",
      },
    ],
    [
      "an evening in New York is not the all-day date after it",
      { start: "2026-11-11T19:00:00", ...newYorkZone },
      {
        ...newYorkZone,
        recurrenceOverrides: {
          "2026-11-12T19:00:00": {
            start: "2026-11-12T00:00:00",
            duration: "P1D",
            showWithoutTime: true,
          },
        },
      },
      newYork("2026-11-11T19:00", "2026-11-11T19:30"),
      newYork("2026-11-12T10:00", "2026-11-12T10:30"),
      { all_day: false, time_zone: "America/New_York", duration: "PT1H" },
    ],
    [
      "an event whose file has no later end is at its start",
      { start: "2026-11-12T10:00:00", duration: null },
      { duration: null },
      ["2026-11-12T09:30:00Z", "2026-11-12T10:30:00Z", "Asia/Seoul"],
      ["2026-11-12T10:00:01Z", "2026-11-12T10:30:00Z", "Asia/Seoul"],
      { duration: null, utc_end: null },
    ],
    [
      "the days of a duration are days of the calendar",
      { start: "2027-03-12T10:00:00", ...newYorkZone, duration: "P3D" },
      { ...newYorkZone, duration: "P3D" },
      ["2027-03-15T13:30:00Z", "2027-03-15T13:45:00Z", "Asia/Seoul"],
      ["2027-03-15T14:00:00Z", "2027-03-15T14:30:00Z", "Asia/Seoul"],
      { utc_end: "2027-03-15T14:00:00Z" },
    ],
    [
      "the days up to an end in the file are 24 hours",
      { start: "2027-03-12T10:00:00", ...newYorkZone, duration: "P2DT23H" },
      { ...newYorkZone, ...endInFile, duration: "P2DT23H" },
      ["2027-03-15T13:30:00Z", "2027-03-15T13:45:00Z", "Asia/Seoul"],
      ["2027-03-15T14:00:00Z", "2027-03-15T14:30:00Z", "Asia/Seoul"],
      { duration: "P2DT23H", utc_end: "2027-03-15T14:00:00Z" },
    ],
    [
      "a changed date says itself whether the file has its end",
      {
        ...endInFile,
        start: "2027-03-12T10:00:00",
        ...newYorkZone,
        duration: "P2DT23H",
      },
      {
        ...newYorkZone,
        recurrenceOverrides: {
          "2027-03-12T09:00:00": {
            ...endInFile,
            start: "2027-03-12T10:00:00",
            duration: "P2DT23H",
          },
        },
      },
      ["2027-03-15T13:30:00Z", "2027-03-15T13:45:00Z", "Asia/Seoul"],
      ["2027-03-15T14:00:00Z", "2027-03-15T14:30:00Z", "Asia/Seoul"],
      { duration: "P2DT23H", utc_end: "2027-03-15T14:00:00Z" },
    ],
    [
      "an end in the file without a time zone is a local time",
      { start: "2027-03-13T22:00:00", duration: "PT10H" },
      { ...endInFile, timeZone: null, duration: "PT10H" },
      ["2027-03-14T11:30:00Z", "2027-03-14T11:45:00Z", "America/New_York"],
      ["2027-03-14T12:00:00Z", "2027-03-14T12:30:00Z", "America/New_York"],
      { time_zone: null, utc_end: "2027-03-14T12:00:00Z" },
    ],
    [
      "an all-day end in the file is a midnight",
      { start: "2027-03-13T00:00:00", ...endInFile, duration: "P2D" },
      { ...dated, timeZone: null, duration: "P2D" },
      ["2027-03-15T03:30:00Z", "2027-03-15T03:45:00Z", "America/New_York"],
      ["2027-03-15T04:00:00Z", "2027-03-15T04:30:00Z", "America/New_York"],
      { all_day: true, utc_end: "2027-03-15T04:00:00Z" },
    ],
    [
      "a changed date of an all-day series has its own time",
      { start: "2026-11-12T10:00:00", timeZone: "Asia/Seoul" },
      { ...dated, timeZone: null, duration: "P1D" },
      seoul("10:30:00", "11:00:00"),
      seoul("15:00:00", "15:30:00"),
      {
        all_day: false,
        time_zone: "Asia/Seoul",
        duration: "PT1H",
        utc_start: "2026-11-12T01:00:00Z",
        utc_end: "2026-11-12T02:00:00Z",
      },
    ],
    [
      "a changed date in UTC has its own time too",
      { start: "2026-11-12T01:00:00" },
      { ...dated, timeZone: null, duration: "P1D" },
      seoul("10:30:00", "11:00:00"),
      seoul("01:00:00", "02:00:00"),
      { all_day: false, time_zone: "Etc/UTC" },
    ],
    [
      "a range ends at the millisecond",
      { start: "2026-11-12T10:00:00", timeZone: "Asia/Seoul" },
      { timeZone: "Asia/Seoul" },
      seoul("09:30:00", "10:00:00.500"),
      seoul("09:30:00", "10:00:00"),
      {},
    ],
  ])("%s", async (_case, occurrence, series, inside, outside, shown) => {
    expect(await seen([occurrence], series, inside)).toMatchObject([
      {
        event_id: "occ1",
        base_event_id: "ev1",
        start: occurrence.start,
        ...shown,
      },
    ]);
    expect(await seen([occurrence], series, outside)).toEqual([]);
  });

  test("two dates at one start keep their own lengths", async () => {
    const start = "2030-06-05T10:00:00";
    const items = await seen(
      [
        { start, timeZone: "Asia/Seoul", duration: "PT15M" },
        { start, timeZone: "Asia/Seoul", duration: "PT2H" },
      ],
      {
        timeZone: "Asia/Seoul",
        duration: "PT2H",
        recurrenceOverrides: {
          "2030-06-04T10:00:00": { start, duration: "PT15M" },
        },
      },
      ["2030-06-05T01:00:00Z", "2030-06-05T03:00:00Z", "Asia/Seoul"],
    );
    expect(items.map(({ utc_end }) => utc_end)).toEqual([
      "2030-06-05T01:15:00Z",
      "2030-06-05T03:00:00Z",
    ]);
  });

  test("asks for the seconds around a range", async () => {
    await seen([], {}, [
      "2027-06-01T09:30:00.500Z",
      "2027-06-01T10:00:00.500Z",
      "Pacific/Kiritimati",
    ]);
    expect(sent().calls[0]![1]).toMatchObject({
      filter: {
        conditions: [
          { after: "2027-05-31T06:30:00Z" },
          { before: "2027-06-02T00:00:01Z" },
        ],
      },
    });
  });

  test("sorts a page by the real start", async () => {
    const items = await seen(
      [
        { start: "2026-11-11T20:00:00" },
        { start: "2026-11-12T00:00:00", timeZone: "Asia/Seoul" },
      ].toReversed(),
      {},
      ["2026-11-11T00:00:00Z", "2026-11-13T00:00:00Z", "Asia/Seoul"],
    );
    expect(items.map((one) => one.utc_start)).toEqual([
      "2026-11-11T15:00:00Z",
      "2026-11-11T20:00:00Z",
    ]);
  });

  test.each<[string, object, object, object]>([
    [
      "an all-day event has no moment",
      { start: "2026-11-12T00:00:00", duration: "P1D" },
      { ...dated, timeZone: null },
      { all_day: true, time_zone: null, utc_start: null, utc_end: null },
    ],
    [
      "a changed date of an all-day series has one",
      { start: "2026-11-12T10:00:00", timeZone: "Asia/Seoul" },
      { ...dated, timeZone: null },
      {
        all_day: false,
        time_zone: "Asia/Seoul",
        utc_start: "2026-11-12T01:00:00Z",
        utc_end: "2026-11-12T02:00:00Z",
      },
    ],
  ])("pim_get_event: %s", async (_case, occurrence, series, shown) => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        list: [
          {
            ...event,
            id: "occ1",
            timeZone: "Etc/UTC",
            recurrenceId: "2026-11-12T00:00:00",
            ...occurrence,
          },
          { "@type": "Event", id: "ev1", ...series },
        ],
        notFound: [],
      },
    });
    expect(
      (await env.call("pim_get_event", { event_id: "occ1" })).structured,
    ).toMatchObject(shown);
  });

  test("pim_search_events leaves tasks out and still pages past them", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/query": { ids: ["ev1", "t1"], position: 0, total: 3 },
      "CalendarEvent/get": {
        list: [
          event,
          {
            "@type": "Task",
            id: "t1",
            baseEventId: "t2",
            calendarIds: { c1: true },
            title: "File taxes",
          },
        ],
        notFound: [],
      },
    });
    const range = {
      after: "2026-11-10T00:00:00Z",
      before: "2026-11-17T00:00:00Z",
      time_zone: "Asia/Seoul",
    };
    const { structured } = await env.call("pim_search_events", range);
    expect(
      (structured!.items as { event_id: string }[]).map(
        ({ event_id }) => event_id,
      ),
    ).toEqual(["ev1"]);
    await env.call("pim_search_events", {
      ...range,
      cursor: structured!.next_cursor,
    });
    expect(sent(1).calls[0]![1].position).toBe(2);
  });

  test("an event read directly is its own base, not an occurrence", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": { notFound: [], list: [event] },
    });
    expect(
      (await env.call("pim_get_event", { event_id: "ev1" })).structured,
    ).toMatchObject({
      base_event_id: null,
      recurrence_rules: [],
      reminders: [],
      organizer: null,
      participants: [],
    });
  });

  test("pim_get_event reads the rule of an occurrence from its series", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        notFound: [],
        list: [
          {
            ...event,
            id: "occ2",
            start: "2026-11-19T09:30:00",
            recurrenceId: "2026-11-19T09:30:00",
          },
          { ...event, recurrenceRule: { frequency: "weekly", count: 3 } },
        ],
      },
    });
    expect(
      (await env.call("pim_get_event", { event_id: "occ2" })).structured,
    ).toMatchObject({
      event_id: "occ2",
      base_event_id: "ev1",
      start: "2026-11-19T09:30:00",
      recurrence_rules: [{ frequency: "weekly", count: 3 }],
    });
  });

  test("pim_get_event shows reminders of every client", async () => {
    const offset = (offset: string, more: object = {}) => ({
      "@type": "OffsetTrigger",
      offset,
      ...more,
    });
    const alarm = (...properties: [string, string][]) => ({
      name: "valarm",
      properties: properties.map(([name, value]) => [
        name,
        {},
        "unknown",
        value,
      ]),
    });
    const absolute = {
      "@type": "AbsoluteTrigger",
      when: "2026-11-11T00:00:00Z",
    };
    const alerts = {
      k1: { action: "display", trigger: offset("-PT15M") },
      k2: {
        action: "email",
        trigger: offset("-P1W1DT2H", { relativeTo: "start" }),
      },
      k3: {
        action: "display",
        trigger: offset("-P1D"),
        iCalendar: alarm(["description", "write to me@email.example"]),
      },
      k4: {
        trigger: offset("-PT5M", { relativeTo: "end" }),
        iCalendar: alarm(["action", "AUDIO"]),
      },
      k5: {
        action: "display",
        iCalendar: alarm(["description", "x"], ["trigger", "PT0S"]),
      },
      k6: { action: "display", trigger: offset("PT10M") },
      k7: { action: "display", trigger: offset("-PT90S") },
      k8: { trigger: absolute, iCalendar: alarm(["action", "NONE"]) },
    };
    env.stalwart.jmap = answer({
      "CalendarEvent/get": { notFound: [], list: [{ ...event, alerts }] },
    });
    const { structured } = await env.call("pim_get_event", { event_id: "ev1" });
    expect(
      structured!.reminders.map((one: Record<string, unknown>) => [
        one.action,
        one.minutes_before_start,
      ]),
    ).toEqual([
      ["display", 15],
      ["email", 11640],
      ["email", 1440],
      ["audio", null],
      ["display", 0],
      ["display", null],
      ["display", null],
      ["none", null],
    ]);
    expect(structured!.reminders[3].trigger).toEqual(alerts.k4.trigger);
    expect(structured!.reminders[7].trigger).toEqual(absolute);
  });

  test("pim_get_event returns the people and the description", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        notFound: [],
        list: [
          {
            ...event,
            uid: "uid-1",
            description: "Bring card",
            organizerCalendarAddress: "mailto:host@example.test",
            participants: {
              p1: {
                "@type": "Participant",
                name: "Friend",
                calendarAddress: "MAILTO:friend@example.test",
                roles: { required: true },
                participationStatus: "accepted",
              },
              p2: {
                "@type": "Participant",
                calendarAddress: "mailto:host@example.test",
              },
            },
          },
        ],
      },
    });
    const result = await env.call("pim_get_event", { event_id: "ev1" });
    expect(result.structured).toMatchObject({
      event_id: "ev1",
      uid: "uid-1",
      description: "Bring card",
      organizer: "host@example.test",
      participants: [
        {
          name: "Friend",
          email: "friend@example.test",
          roles: ["required"],
          participation_status: "accepted",
        },
        {
          name: null,
          email: "host@example.test",
          roles: [],
          participation_status: null,
        },
      ],
      participant_count: 2,
    });
  });

  test("pim_get_event prefers an email over another kind of address", async () => {
    const host = "/principals/host";
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        notFound: [],
        list: [
          {
            ...event,
            organizerCalendarAddress: host,
            participants: {
              p1: {
                "@type": "Participant",
                calendarAddress: "/principals/ada",
                email: "ada@example.test",
              },
              p2: {
                "@type": "Participant",
                calendarAddress: host,
                email: "host@example.test",
              },
            },
          },
        ],
      },
    });
    const { structured } = await env.call("pim_get_event", { event_id: "ev1" });
    expect(structured).toMatchObject({
      organizer: "host@example.test",
      participants: [
        { email: "ada@example.test" },
        { email: "host@example.test" },
      ],
    });

    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        notFound: [],
        list: [{ ...event, participants: { p1: { email: "a@example.test" } } }],
      },
    });
    expect(
      (await env.call("pim_get_event", { event_id: "ev1" })).structured,
    ).toMatchObject({
      organizer: null,
      participants: [{ email: "a@example.test" }],
    });
  });

  test("pim_get_event finds neither an unknown ID nor a task", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        list: [{ "@type": "Task", id: "t1", baseEventId: "t1" }],
        notFound: ["x"],
      },
    });
    for (const event_id of ["x", "t1"])
      expect((await env.call("pim_get_event", { event_id })).error?.code).toBe(
        "NOT_FOUND",
      );
  });
});

describe("contacts", () => {
  const card = {
    id: "k1",
    addressBookIds: { b1: true },
    kind: "individual",
    name: { full: "Ada Example" },
    emails: { e1: { address: "ada@example.test" } },
    phones: { p1: { number: "+82 10 0000 0000" } },
    organizations: { o1: { name: "Example Org" } },
  };

  test("pim_list_address_books", async () => {
    env.stalwart.jmap = answer({
      "AddressBook/get": {
        list: [
          {
            id: "b1",
            name: "Contacts",
            description: null,
            isDefault: true,
            sortOrder: 0,
          },
        ],
      },
    });
    expect((await env.call("pim_list_address_books")).structured).toEqual({
      items: [
        {
          address_book_id: "b1",
          name: "Contacts",
          description: null,
          is_default: true,
        },
      ],
    });
  });

  test("pim_search_contacts", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/query": { ids: ["k1"], position: 0, total: 1 },
      "ContactCard/get": { list: [card], notFound: [] },
    });
    const result = await env.call("pim_search_contacts", {
      text: "ada",
      address_book_id: "b1",
    });
    expect(result.structured).toEqual({
      items: [
        {
          contact_id: "k1",
          address_book_ids: ["b1"],
          kind: "individual",
          name: "Ada Example",
          emails: ["ada@example.test"],
          phones: ["+82 10 0000 0000"],
          organizations: ["Example Org"],
        },
      ],
      total: 1,
      next_cursor: null,
    });
    expect(sent().calls[0]![1].filter).toEqual({
      operator: "AND",
      conditions: [{ inAddressBook: "b1" }, { text: "ada" }],
    });
    expect(sent().using).toContain("urn:ietf:params:jmap:contacts");
  });

  test("contacts are sorted by the date the caller names", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/query": { ids: ["k1"], position: 0, total: 2 },
      "ContactCard/get": { list: [card], notFound: [] },
    });
    for (const [index, [input, property, isAscending]] of (
      [
        [{}, "created", false],
        [{ order: "asc" }, "created", true],
        [{ sort: "updated" }, "updated", false],
        [{ sort: "updated", order: "asc" }, "updated", true],
      ] as const
    ).entries()) {
      await env.call("pim_search_contacts", input);
      expect(sent(index).calls[0]![1].sort).toEqual([
        { property, isAscending },
      ]);
    }
    const { structured } = await env.call("pim_search_contacts", {});
    expect(
      (
        await env.call("pim_search_contacts", {
          sort: "updated",
          cursor: structured!.next_cursor,
        })
      ).error?.code,
    ).toBe("CURSOR_INVALID");
  });

  test("a search without conditions sends a filter that every contact matches", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/query": { ids: [], position: 0, total: 0 },
      "ContactCard/get": { list: [], notFound: [] },
    });
    await env.call("pim_search_contacts", {});
    expect(sent().calls[0]![1].filter).toEqual({
      operator: "NOT",
      conditions: [{ createdBefore: "1970-01-01T00:00:00Z" }],
    });
  });

  test("groups are asked for in the case that Stalwart stores", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/query": { ids: [], position: 0, total: 0 },
      "ContactCard/get": { list: [], notFound: [] },
    });
    await env.call("pim_search_contacts", { kind: "group" });
    expect(sent().calls[0]![1].filter).toEqual({
      operator: "AND",
      conditions: [{ kind: "GROUP" }],
    });
  });

  test("names fall back to their components", async () => {
    env.stalwart.jmap = answer({
      "ContactCard/get": {
        notFound: [],
        list: [
          {
            ...card,
            name: {
              components: [
                { kind: "given", value: "Ada" },
                { kind: "surname", value: "Example" },
              ],
            },
            notes: { n1: { note: "Met at a conference" } },
          },
        ],
      },
    });
    const result = await env.call("pim_get_contact", { contact_id: "k1" });
    expect(result.structured).toMatchObject({
      name: "Ada Example",
      notes: ["Met at a conference"],
    });
    expect(result.structured!.card).toMatchObject({ id: "k1" });
  });
});

describe("account settings", () => {
  test("pim_get_vacation", async () => {
    env.stalwart.jmap = answer({
      "VacationResponse/get": {
        state: "s1",
        list: [
          {
            id: "singleton",
            isEnabled: true,
            fromDate: null,
            toDate: "2026-11-20T00:00:00Z",
            subject: "Away",
            textBody: "Back soon",
            htmlBody: "<p>Back soon</p>",
          },
        ],
        notFound: [],
      },
    });
    expect((await env.call("pim_get_vacation")).structured).toEqual({
      enabled: true,
      from_date: null,
      to_date: "2026-11-20T00:00:00Z",
      subject: "Away",
      text_body: "Back soon",
      html_body: "<p>Back soon</p>",
    });
  });

  test("pim_get_vacation on an account that never set one", async () => {
    // Stalwart answers notFound until the first VacationResponse/set.
    env.stalwart.jmap = answer({
      "VacationResponse/get": {
        state: "n",
        list: [],
        notFound: ["singleton"],
      },
    });
    expect((await env.call("pim_get_vacation")).structured).toEqual({
      enabled: false,
      from_date: null,
      to_date: null,
      subject: null,
      text_body: null,
      html_body: null,
    });
  });

  test("pim_list_sieve_scripts and pim_get_sieve_script", async () => {
    env.stalwart.jmap = answer({
      "SieveScript/get": {
        state: "s1",
        list: [
          { id: "s1", name: "filters", isActive: true, blobId: "bs1" },
          { id: "s2", name: "vacation", isActive: false, blobId: "bs2" },
        ],
        notFound: [],
      },
      "Blob/get": {
        list: [{ id: "bs1", "data:asText": 'require "fileinto";\n' }],
        notFound: [],
      },
    });
    expect((await env.call("pim_list_sieve_scripts")).structured).toEqual({
      items: [
        {
          script_id: "s1",
          name: "filters",
          active: true,
          vacation_reply: false,
        },
        {
          script_id: "s2",
          name: "vacation",
          active: false,
          vacation_reply: true,
        },
      ],
    });
    const script = await env.call("pim_get_sieve_script", { script_id: "s1" });
    expect(script.structured).toEqual({
      script_id: "s1",
      name: "filters",
      active: true,
      content: 'require "fileinto";\n',
    });
    const calls = sent(1).calls;
    expect(calls[1]![1]["#ids"]).toEqual({
      resultOf: "c0",
      name: "SieveScript/get",
      path: "/list/*/blobId",
    });
  });
});
