import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { answer } from "../fixtures/answer.ts";
import { serveCalendars } from "../fixtures/caldav.ts";
import { connected, type Connected } from "../fixtures/client.ts";
import type { MethodCall } from "../fixtures/stalwart.ts";

let env: Connected;
const tools = [
  "pim_list_tasks",
  "pim_get_task",
  "pim_create_task",
  "pim_update_task",
  "pim_complete_task",
  "pim_delete_task",
];
beforeEach(async () => {
  env = await connected({ tools });
});
const inSeoul = async () => {
  await env.stop();
  env = await connected({ tools, timeZone: "Asia/Seoul" });
};
afterEach(() => env.stop());

const calls = () => env.stalwart.jmapRequests.flatMap(({ calls }) => calls);
const written = (): Record<string, any> | undefined =>
  calls().find(([name]) => name === "CalendarEvent/set")?.[1];

const task = {
  "@type": "Task",
  id: "t1",
  baseEventId: "t1",
  uid: "uid-1",
  calendarIds: { c1: true },
  title: "File taxes",
  due: "2030-03-08T10:00:00",
  timeZone: "Asia/Seoul",
  progress: "needs-action",
};
const dateOnly = {
  name: "vtodo",
  convertedProperties: { due: { parameters: { value: "DATE" } } },
};
const dated = {
  ...task,
  due: "2030-03-08T00:00:00",
  timeZone: null,
  iCalendar: dateOnly,
};
const completed = (at: string) => ["completed", {}, "unknown", at];
const sorted = ["x-sort-order", {}, "unknown", "12"];
const mailed = {
  k1: {
    "@type": "Alert",
    action: "email",
    trigger: { "@type": "OffsetTrigger", offset: "-PT15M" },
  },
};

describe("reading", () => {
  const serve = (...entries: Record<string, any>[]) => {
    env.stalwart.jmap = (sent) => {
      const { position, limit } = sent[0]![1] as Record<string, number>;
      const page = entries.slice(position, position! + limit!);
      return sent.map(([name, , id]): MethodCall => [
        name,
        name === "CalendarEvent/query"
          ? {
              ids: page.map((one) => one.id),
              position: page.length ? position : 0,
              total: entries.length,
              queryState: "s1",
            }
          : { list: page, notFound: [] },
        id,
      ]);
    };
  };
  const list = async (input: Record<string, unknown> = {}) =>
    (await env.call("pim_list_tasks", { time_zone: "Asia/Seoul", ...input }))
      .structured!;
  const ids = async (input: Record<string, unknown> = {}) =>
    (await list(input)).items.map((one: { task_id: string }) => one.task_id);
  const event = { "@type": "Event", id: "ev1", calendarIds: { c1: true } };

  test("lists tasks by due date, undated ones last, and leaves events out", async () => {
    serve(
      { "@type": "Task", id: "undated", calendarIds: { c1: true } },
      event,
      { ...task, id: "ten-in-new-york", timeZone: "America/New_York" },
      { ...task, id: "ten-in-seoul" },
      { ...dated, id: "day" },
    );
    const { items, total, next_cursor, complete } = await list();
    expect(
      items.map((one: Record<string, unknown>) => [
        one.task_id,
        one.due,
        one.utc_due,
        one.progress,
      ]),
    ).toEqual([
      ["day", "2030-03-08", null, "needs-action"],
      [
        "ten-in-seoul",
        "2030-03-08T10:00:00",
        "2030-03-08T01:00:00Z",
        "needs-action",
      ],
      [
        "ten-in-new-york",
        "2030-03-08T10:00:00",
        "2030-03-08T15:00:00Z",
        "needs-action",
      ],
      ["undated", null, null, "needs-action"],
    ]);
    expect({ total, next_cursor, complete }).toEqual({
      total: 4,
      next_cursor: null,
      complete: true,
    });
    expect(calls()[0]![1]).not.toHaveProperty("filter");
  });

  test("a date begins at midnight where the person is", async () => {
    serve(
      { ...dated, id: "day" },
      { ...task, id: "floating", timeZone: null },
      { ...task, id: "early", due: "2030-03-08T05:00:00" },
    );
    expect(await ids()).toEqual(["day", "early", "floating"]);
    const eight = "2030-03-08T08:00:00+09:00";
    expect(await ids({ due_before: eight })).toEqual(["day", "early"]);
    expect(await ids({ due_after: eight })).toEqual(["floating"]);
    const inNewYork = { time_zone: "America/New_York" };
    expect(await ids({ due_before: eight, ...inNewYork })).toEqual(["early"]);
    expect(await ids(inNewYork)).toEqual(["early", "day", "floating"]);
  });

  test("takes the time zone of the person from the setting", async () => {
    await inSeoul();
    serve({ ...dated, id: "day" }, { ...dated, id: "same" });
    const list = async (input: Record<string, unknown>) =>
      env.call("pim_list_tasks", {
        due_before: "2030-03-08T08:00:00+09:00",
        ...input,
      });
    const { structured } = await list({ limit: 1 });
    expect(structured!.total).toBe(2);
    const inNewYork = await list({ time_zone: "America/New_York" });
    expect(inNewYork.structured!.total).toBe(0);
    const next = { limit: 1, cursor: structured!.next_cursor };
    expect((await list({ ...next, time_zone: "Asia/Seoul" })).isError).toBe(
      false,
    );
    expect((await list({ ...next, time_zone: "Etc/UTC" })).error?.code).toBe(
      "CURSOR_INVALID",
    );
  });

  test("the descriptions name the configured time zone", async () => {
    const named = async () =>
      (await env.client.listTools()).tools
        .filter(({ description }) =>
          description?.includes("in which the person"),
        )
        .map(({ name, description }) => [
          name,
          description!.includes("which is Asia/Seoul"),
        ]);
    const names = ["pim_list_tasks", "pim_create_task", "pim_update_task"];
    expect(await named()).toEqual(names.map((name) => [name, false]));
    await inSeoul();
    expect(await named()).toEqual(names.map((name) => [name, true]));
  });

  test("filters by calendar, due and progress, and sorts by progress", async () => {
    serve(
      { ...task, id: "done", progress: "completed" },
      { ...task, id: "started", progress: "in-process" },
      { ...task, id: "open" },
      { ...task, id: "dropped", progress: "CANCELLED" },
      { ...task, id: "undated", due: undefined, timeZone: undefined },
      { ...task, id: "later", due: "2030-03-09T10:00:00" },
      {
        ...task,
        id: "done-on-a-phone",
        progress: undefined,
        iCalendar: { properties: [completed("20300308T030000Z")] },
      },
    );
    expect(await ids({ sort: "progress" })).toEqual([
      "started",
      "open",
      "later",
      "undated",
      "dropped",
      "done",
      "done-on-a-phone",
    ]);
    expect(await ids({ progress: ["needs-action", "in-process"] })).toEqual([
      "open",
      "started",
      "later",
      "undated",
    ]);
    expect(await ids({ progress: ["cancelled"] })).toEqual(["dropped"]);
    expect(await ids({ due_before: "2030-03-08T10:00:00+09:00" })).toHaveLength(
      0,
    );
    expect(await ids({ due_after: "2030-03-08T10:00:01+09:00" })).toEqual([
      "later",
    ]);
    env.stalwart.jmapRequests.length = 0;
    await ids({ calendar_id: "c1" });
    expect(calls()[0]![1]).toMatchObject({ filter: { inCalendar: "c1" } });
  });

  test.each<[string, object, string]>([
    ["100 percent", { percentComplete: 100 }, "completed"],
    ["50 percent", { percentComplete: 50 }, "in-process"],
    ["0 percent", { percentComplete: 0 }, "needs-action"],
    [
      "100 percent and a progress",
      { percentComplete: 100, progress: "in-process" },
      "in-process",
    ],
  ])("a phone stores %s", async (_case, fields, expected) => {
    serve({ ...task, progress: undefined, ...fields });
    expect((await list()).items[0].progress).toBe(expected);
    expect(await ids({ progress: [expected] })).toEqual(["t1"]);
  });

  const inNewYork = { tzid: "America/New_York" };
  const kept = (name: string, value: string, parameters: object = inNewYork) =>
    ({ properties: [[name, parameters, "unknown", value]] }) as const;
  const at = (
    due: string | null,
    time_zone: string | null,
    utc_due: string | null,
  ) => ({
    due,
    time_zone,
    utc_due,
  });
  test.each<[string, object, object]>([
    [
      "a start and hours",
      { start: "2030-03-08T09:00:00", timeZone: "Etc/UTC", duration: "PT2H" },
      at("2030-03-08T11:00:00", "Etc/UTC", "2030-03-08T11:00:00Z"),
    ],
    [
      "a start and a day and hours in which the clocks change",
      {
        start: "2030-03-09T09:00:00",
        timeZone: "America/New_York",
        duration: "P1DT2H",
      },
      at("2030-03-10T11:00:00", "America/New_York", "2030-03-10T15:00:00Z"),
    ],
    [
      "hours in which the clocks change",
      {
        start: "2030-03-10T01:00:00",
        timeZone: "America/New_York",
        duration: "PT2H",
      },
      at("2030-03-10T04:00:00", "America/New_York", "2030-03-10T08:00:00Z"),
    ],
    [
      "a date and days",
      {
        start: "2030-03-08T00:00:00",
        timeZone: null,
        duration: "P2D",
        iCalendar: {
          convertedProperties: { start: { parameters: { value: "DATE" } } },
        },
      },
      at("2030-03-10", null, null),
    ],
    [
      "a time that comes twice",
      { iCalendar: kept("due", "20301103T013000") },
      at("2030-11-03T01:30:00", "America/New_York", "2030-11-03T05:30:00Z"),
    ],
    [
      "a time that the clocks skip",
      { iCalendar: kept("due", "20300310T023000") },
      at("2030-03-10T03:30:00", "America/New_York", "2030-03-10T07:30:00Z"),
    ],
    [
      "such a time beside a start in another time zone",
      {
        start: "2030-11-01T09:00:00",
        timeZone: "Asia/Seoul",
        iCalendar: kept("due", "20301103T013000"),
      },
      at("2030-11-03T14:30:00", "Asia/Seoul", "2030-11-03T05:30:00Z"),
    ],
    [
      "a start at such a time and hours",
      { duration: "PT2H", iCalendar: kept("dtstart", "20301103T013000") },
      at("2030-11-03T02:30:00", "America/New_York", "2030-11-03T07:30:00Z"),
    ],
    [
      "a time in a zone that only Stalwart knows",
      { iCalendar: kept("due", "20301103T013000", { tzid: "Office" }) },
      at("2030-11-03T01:30:00", "Office", null),
    ],
    [
      "a time beside a start without one",
      {
        start: "2030-03-08T00:00:00",
        due: "2030-03-09T10:00:00",
        timeZone: "Asia/Seoul",
        showWithoutTime: true,
      },
      at("2030-03-09T10:00:00", "Asia/Seoul", "2030-03-09T01:00:00Z"),
    ],
    [
      "the first day of the calendar",
      { due: "0001-01-01T00:00:00", timeZone: "Etc/UTC" },
      at("0001-01-01T00:00:00", "Etc/UTC", "0001-01-01T00:00:00Z"),
    ],
    [
      "a duration that no calendar holds",
      { start: "2030-03-08T09:00:00", duration: "P99999999999W" },
      at(null, null, null),
    ],
    [
      "words",
      { iCalendar: kept("due", "tomorrow", {}) },
      at("tomorrow", null, null),
    ],
    [
      "a day that no month has",
      { iCalendar: kept("due", "20300230T100000", {}) },
      at("20300230T100000", null, null),
    ],
  ])("shows a due that is stored as %s", async (_case, fields, expected) => {
    serve({ ...task, due: undefined, timeZone: undefined, ...fields });
    expect((await list()).items[0]).toMatchObject(expected);
    const { utc_due } = expected as { utc_due: string | null };
    if (!utc_due) return;
    expect(await ids({ due_after: utc_due })).toEqual(["t1"]);
    expect(await ids({ due_before: utc_due })).toEqual([]);
  });

  test("reads every page and pages through the sorted tasks", async () => {
    serve(
      ...Array.from({ length: 700 }, (_, index) => ({
        ...event,
        id: `e${index}`,
      })),
      { ...task, id: "second" },
      { ...task, id: "first", due: "2030-03-07T10:00:00" },
    );
    const page = await list({ limit: 1 });
    expect(page).toMatchObject({
      items: [{ task_id: "first" }],
      total: 2,
      complete: true,
    });
    expect(await ids({ limit: 1, cursor: page.next_cursor })).toEqual([
      "second",
    ]);
    expect(
      (await env.call("pim_list_tasks", { cursor: page.next_cursor })).error
        ?.code,
    ).toBe("CURSOR_INVALID");
  });

  test("asks for no more entries than one request may read", async () => {
    env.stalwart.maxObjectsInGet = 2;
    serve(
      event,
      { ...task, id: "second" },
      { ...event, id: "ev2" },
      { ...task, id: "first", due: "2030-03-07T10:00:00" },
      { ...task, id: "third", due: "2030-03-09T10:00:00" },
    );
    expect(await list()).toMatchObject({
      items: [
        { task_id: "first" },
        { task_id: "second" },
        { task_id: "third" },
      ],
      complete: true,
    });
    const limits = calls().flatMap(([name, { limit }]) =>
      name === "CalendarEvent/query" ? [limit] : [],
    );
    expect(limits).toEqual([2, 2, 2]);
  });

  test("the last page ends at the most entries that it reads", async () => {
    env.stalwart.maxObjectsInGet = 300;
    serve(
      { ...task, id: "early" },
      ...Array.from({ length: 4999 }, (_, index) => ({
        ...event,
        id: `e${index}`,
      })),
      { ...task, id: "unread" },
    );
    expect(await list()).toMatchObject({ total: 1, complete: false });
  });

  test("says when it stopped before the end", async () => {
    serve(
      { ...task, id: "early" },
      ...Array.from({ length: 5000 }, (_, index) => ({
        ...event,
        id: `e${index}`,
      })),
      { ...task, id: "unread" },
    );
    expect(await list()).toMatchObject({
      items: [{ task_id: "early" }],
      complete: false,
    });
  });

  test("reads one task with its details", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        list: [
          {
            ...task,
            description: "Form 12",
            progress: "completed",
            percentComplete: 100,
            priority: 1,
            recurrenceRule: { frequency: "yearly" },
            iCalendar: { properties: [completed("20300308T030000Z")] },
            alerts: mailed,
          },
        ],
        notFound: [],
      },
    });
    expect(
      (await env.call("pim_get_task", { task_id: "t1" })).structured,
    ).toEqual({
      task_id: "t1",
      calendar_ids: ["c1"],
      title: "File taxes",
      start: null,
      due: "2030-03-08T10:00:00",
      time_zone: "Asia/Seoul",
      utc_due: "2030-03-08T01:00:00Z",
      progress: "completed",
      percent_complete: 100,
      completed_at: "2030-03-08T03:00:00Z",
      priority: 1,
      repeats: true,
      has_participants: false,
      uid: "uid-1",
      description: "Form 12",
      recurrence_rules: [{ frequency: "yearly" }],
      reminders: [
        {
          action: "email",
          minutes_before_start: 15,
          trigger: mailed.k1.trigger,
        },
      ],
    });
  });

  test("an event is not a task", async () => {
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        list: [{ ...task, "@type": "Event" }],
        notFound: [],
      },
    });
    for (const [tool, input] of [
      ["pim_get_task", {}],
      ["pim_update_task", { title: "x" }],
      ["pim_complete_task", {}],
      ["pim_delete_task", {}],
    ] as const)
      expect(
        (await env.call(tool, { task_id: "t1", ...input })).error?.code,
      ).toBe("NOT_FOUND");
    expect(written()).toBeUndefined();
  });
});

describe("creating", () => {
  test.each([
    [{ due: "2030-03-08T10:00:00" }, "Asia/Seoul"],
    [
      { due: "2030-03-08T10:00:00", time_zone: "America/New_York" },
      "America/New_York",
    ],
    [{ due: "2030-03-08" }, null],
  ])("with a configured time zone, %j is in %s", async (input, zone) => {
    await inSeoul();
    env.stalwart.jmap = answer({
      "CalendarEvent/set": { created: { new: { id: "t9" } } },
    });
    await env.call("pim_create_task", {
      calendar_id: "c1",
      title: "File taxes",
      ...input,
    });
    expect(written()!.create.new.timeZone).toBe(zone);
  });

  test("refuses a due that comes twice in the configured time zone", async () => {
    await env.stop();
    env = await connected({ tools, timeZone: "America/New_York" });
    const { isError, content } = await env.client.callTool({
      name: "pim_create_task",
      arguments: { calendar_id: "c1", title: "x", due: "2030-11-03T01:30:00" },
    });
    expect(isError).toBe(true);
    expect(JSON.stringify(content)).toContain("Etc/UTC");
  });

  test.each<[string, object, object]>([
    [
      "at a time",
      { due: "2030-03-08T10:00:00", time_zone: "Asia/Seoul", priority: 1 },
      { due: "2030-03-08T10:00:00", timeZone: "Asia/Seoul", priority: 1 },
    ],
    [
      "on a date",
      { due: "2030-03-08", description: "Form 12" },
      {
        due: "2030-03-08T00:00:00",
        timeZone: null,
        iCalendar: dateOnly,
        description: "Form 12",
      },
    ],
    ["without a due", {}, {}],
  ])("a task %s", async (_case, input, fields) => {
    env.stalwart.jmap = answer({
      "CalendarEvent/set": { created: { new: { id: "t9" } } },
    });
    const calendars = serveCalendars(env.stalwart);
    const { structured } = await env.call("pim_create_task", {
      calendar_id: "c1",
      title: "File taxes",
      ...input,
    });
    expect(structured).toEqual({ task_id: "t9", uid: expect.any(String) });
    expect(calendars.files.size).toBe(1);
    expect(written()).toMatchObject({ sendSchedulingMessages: false });
    expect(written()!.create.new).toEqual({
      "@type": "Task",
      uid: structured!.uid,
      calendarIds: { c1: true },
      title: "File taxes",
      progress: "needs-action",
      ...fields,
    });
  });
});

test("a call that ends while the file is completed names the task", async () => {
  await env.stop();
  env = await connected({ tools: ["pim_create_task"], timeoutMs: 300 });
  env.stalwart.jmap = answer({
    "CalendarEvent/set": { created: { new: { id: "t9" } } },
  });
  env.stalwart.dav = () => new Promise(() => {});
  expect(
    (await env.call("pim_create_task", { calendar_id: "c1", title: "x" }))
      .structured,
  ).toEqual({ task_id: "t9", uid: expect.any(String), incomplete_file: true });
});

describe("changing", () => {
  const stored = (fields: object = {}) => {
    env.stalwart.jmapRequests.length = 0;
    env.stalwart.jmap = answer({
      "CalendarEvent/get": { list: [{ ...task, ...fields }], notFound: [] },
      "CalendarEvent/set": { updated: { t1: null }, destroyed: ["t1"] },
    });
  };
  const update = async (input: object) =>
    (await env.call("pim_update_task", { task_id: "t1", ...input })).error
      ?.code;
  const patch = () => written()?.update.t1;
  const date = { parameters: { value: "DATE" } };

  test("changes only the given fields", async () => {
    stored();
    expect(
      await update({
        title: "File taxes online",
        description: null,
        priority: null,
        calendar_id: "c2",
      }),
    ).toBeUndefined();
    expect(patch()).toEqual({
      title: "File taxes online",
      description: null,
      priority: null,
      calendarIds: { c2: true },
    });
  });

  test.each<[string, object, object, object]>([
    [
      "a time to another time",
      {},
      { due: "2030-03-09T11:00:00", time_zone: "Asia/Seoul" },
      { due: "2030-03-09T11:00:00", timeZone: "Asia/Seoul" },
    ],
    [
      "a time to a date",
      {},
      { due: "2030-03-09" },
      { due: "2030-03-09T00:00:00", timeZone: null, iCalendar: dateOnly },
    ],
    [
      "a time to a date beside data of another client",
      { iCalendar: { name: "vtodo", properties: [sorted] } },
      { due: "2030-03-09" },
      {
        due: "2030-03-09T00:00:00",
        timeZone: null,
        "iCalendar/convertedProperties": { due: date },
      },
    ],
    [
      "a date to a time",
      dated,
      { due: "2030-03-09T11:00:00", time_zone: "Asia/Seoul" },
      {
        due: "2030-03-09T11:00:00",
        timeZone: "Asia/Seoul",
        "iCalendar/convertedProperties/due": null,
      },
    ],
    ["a time to nothing", {}, { due: null }, { due: null, timeZone: null }],
    [
      "a due and the start that a phone sets to the same time",
      { start: task.due },
      { due: "2030-03-09T11:00:00", time_zone: "Asia/Seoul" },
      {
        due: "2030-03-09T11:00:00",
        start: "2030-03-09T11:00:00",
        timeZone: "Asia/Seoul",
      },
    ],
    [
      "both dates of a phone to a time",
      {
        ...dated,
        start: dated.due,
        showWithoutTime: true,
        iCalendar: {
          ...dateOnly,
          convertedProperties: { due: date, start: date },
        },
      },
      { due: "2030-03-09T11:00:00", time_zone: "Asia/Seoul" },
      {
        due: "2030-03-09T11:00:00",
        start: "2030-03-09T11:00:00",
        timeZone: "Asia/Seoul",
        showWithoutTime: null,
        "iCalendar/convertedProperties/due": null,
        "iCalendar/convertedProperties/start": null,
      },
    ],
    [
      "a due after a start of its own",
      { start: "2030-03-01T09:00:00" },
      { due: "2030-03-09T11:00:00", time_zone: "Asia/Seoul" },
      { due: "2030-03-09T11:00:00", timeZone: "Asia/Seoul" },
    ],
  ])("moves %s", async (_case, fields, input, expected) => {
    stored(fields);
    expect(await update(input)).toBeUndefined();
    expect(patch()).toEqual(expected);
  });

  test.each<[string, object, object]>([
    [
      "before it",
      { start: "2030-03-07T09:00:00" },
      { due: "2030-03-06T09:00:00", time_zone: "Asia/Seoul" },
    ],
    [
      "in another time zone",
      { start: "2030-03-07T09:00:00" },
      { due: "2030-03-09T09:00:00", time_zone: "Europe/Paris" },
    ],
    ["as a date", { start: "2030-03-07T09:00:00" }, { due: "2030-03-09" }],
    [
      "beside a duration",
      { due: undefined, start: "2030-03-07T09:00:00", duration: "PT1H" },
      { due: "2030-03-09T09:00:00", time_zone: "Asia/Seoul" },
    ],
  ])(
    "keeps a start of its own and refuses a due %s",
    async (_case, fields, input) => {
      stored(fields);
      expect(await update(input)).toBe("START_REFUSED");
      expect(written()).toBeUndefined();
    },
  );

  test.each([
    ["Etc/UTC", "UTC", "UTC"],
    ["UTC", "Etc/UTC", "UTC"],
    ["Asia/Calcutta", "Asia/Kolkata", "Asia/Calcutta"],
    ["Asia/Seoul", "asia/seoul", "Asia/Seoul"],
  ])("knows %s by its other name %s", async (timeZone, time_zone, sent) => {
    stored({ start: "2030-03-07T09:00:00", timeZone });
    expect(
      await update({ due: "2030-03-09T11:00:00", time_zone }),
    ).toBeUndefined();
    expect(patch()).toEqual({ due: "2030-03-09T11:00:00", timeZone: sent });
  });

  test("a new time without a time zone is in the configured one", async () => {
    const later = { due: "2030-03-09T11:00:00" };
    const { isError, content } = await env.client.callTool({
      name: "pim_update_task",
      arguments: { task_id: "t1", ...later },
    });
    expect(isError).toBe(true);
    expect(JSON.stringify(content)).toContain("PIM_TIME_ZONE");
    await inSeoul();
    stored(dated);
    expect(await update(later)).toBeUndefined();
    expect(patch()).toMatchObject({ ...later, timeZone: "Asia/Seoul" });
    stored();
    expect(await update({ due: "2030-03-09" })).toBeUndefined();
    expect(patch()).toMatchObject({ timeZone: null });
  });

  test("completing and a new due at once both stay", async () => {
    const skipped = ["due", {}, "date-time", "20300310T023000"];
    let properties: unknown[] = [skipped, sorted];
    env.stalwart.jmap = (calls) => {
      const answers = answer({
        "CalendarEvent/get": {
          list: [
            {
              ...task,
              due: undefined,
              iCalendar: { name: "vtodo", properties },
            },
          ],
          notFound: [],
        },
        "CalendarEvent/set": { updated: { t1: null } },
      })(calls);
      for (const [, { update }] of calls)
        properties =
          (update as Record<string, any> | undefined)?.t1[
            "iCalendar/properties"
          ] ?? properties;
      return answers;
    };
    await Promise.all([
      env.call("pim_complete_task", { task_id: "t1" }),
      update({ due: "2030-03-09" }),
    ]);
    expect(properties).toEqual([
      sorted,
      ["completed", {}, "date-time", expect.any(String)],
    ]);
  });

  test("does not say that it cleared a due that a duration sets", async () => {
    stored({ due: undefined, start: "2030-03-07T09:00:00", duration: "PT1H" });
    expect(await update({ due: null })).toBe("START_REFUSED");
    expect(written()).toBeUndefined();
  });

  test("completes a task and keeps what another client stored", async () => {
    for (const [fields, kept] of [
      [{}, undefined],
      [{ iCalendar: dateOnly }, []],
      [{ iCalendar: { name: "vtodo", properties: [sorted] } }, [sorted]],
    ] as const) {
      stored(fields);
      const { structured } = await env.call("pim_complete_task", {
        task_id: "t1",
      });
      expect(structured).toEqual({
        task_id: "t1",
        completed_at: expect.stringMatching(
          /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/,
        ),
      });
      const stamp = [
        "completed",
        {},
        "date-time",
        structured!.completed_at.replaceAll(/[-:]/g, ""),
      ];
      expect(patch()).toEqual({
        progress: "completed",
        percentComplete: 100,
        ...(kept
          ? { "iCalendar/properties": [...kept, stamp] }
          : { iCalendar: { name: "vtodo", properties: [stamp] } }),
      });
    }
  });

  test("a completed task stays as it is, and can be opened again", async () => {
    stored({
      progress: "completed",
      percentComplete: 100,
      iCalendar: { properties: [sorted, completed("20300308T030000Z")] },
    });
    expect(
      (await env.call("pim_complete_task", { task_id: "t1" })).structured,
    ).toEqual({ task_id: "t1", completed_at: "2030-03-08T03:00:00Z" });
    expect(written()).toBeUndefined();
    expect(await update({ progress: "in-process" })).toBeUndefined();
    expect(patch()).toEqual({
      progress: "in-process",
      percentComplete: null,
      "iCalendar/properties": [sorted],
    });
  });

  const due = { due: "2030-03-09" };
  const complete = async () =>
    (await env.call("pim_complete_task", { task_id: "t1" })).error?.code;
  const remove = async () =>
    (await env.call("pim_delete_task", { task_id: "t1" })).error?.code;

  test("no change drops a due that comes twice", async () => {
    stored({
      start: "2030-11-02T09:00:00",
      due: "2030-11-03T01:30:00",
      timeZone: "America/New_York",
    });
    for (const refused of [
      await update({ priority: 1 }),
      await update({ calendar_id: "c2" }),
      await complete(),
    ])
      expect(refused).toBe("DUE_REFUSED");
    expect(written()).toBeUndefined();
    const later = { due: "2030-11-03T02:30:00" };
    expect(
      await update({ ...later, time_zone: "America/New_York", priority: 1 }),
    ).toBeUndefined();
    expect(patch()).toMatchObject({ ...later, priority: 1 });
    env.stalwart.jmapRequests.length = 0;
    expect(await update({ due: null })).toBeUndefined();
    expect(patch()).toEqual({ due: null });
    expect(await remove()).toBeUndefined();
  });

  test("refuses a task with participants and a single occurrence", async () => {
    stored({
      participants: { p1: { calendarAddress: "mailto:friend@example.test" } },
    });
    for (const refused of [
      await update({ title: "x" }),
      await complete(),
      await remove(),
    ])
      expect(refused).toBe("PARTICIPANTS_REFUSED");
    env.stalwart.jmap = answer({
      "CalendarEvent/get": {
        list: [
          { ...task, baseEventId: "t0", recurrenceId: "2030-03-08T10:00:00" },
          { ...task, id: "t0", baseEventId: "t0" },
        ],
        notFound: [],
      },
    });
    for (const refused of [
      await update({ title: "x" }),
      await complete(),
      await remove(),
    ])
      expect(refused).toBe("OCCURRENCE_REFUSED");
    expect(written()).toBeUndefined();
  });

  test.each<[string, object]>([
    ["a rule", { recurrenceRule: { frequency: "weekly" } }],
    ["added dates", { recurrenceOverrides: { "2030-03-10T10:00:00": {} } }],
  ])(
    "keeps the dates and the progress of a task with %s",
    async (_case, fields) => {
      stored(fields);
      for (const refused of [
        await update(due),
        await update({ progress: "in-process" }),
        await complete(),
      ])
        expect(refused).toBe("REPEATING_TASK_REFUSED");
      expect(written()).toBeUndefined();
      expect(await update({ title: "x" })).toBeUndefined();
      expect(await remove()).toBeUndefined();
    },
  );

  test.each<[string, object]>([
    ["the start", { start: "2030-03-08T00:00:00", showWithoutTime: true }],
    ["only the due", { iCalendar: dateOnly }],
  ])(
    "reads the file of a task that repeats, with a date as %s",
    async (_case, fields) => {
      const guest = "ATTENDEE:mailto:friend@example.test";
      const organizer = "ORGANIZER:mailto:friend@example.test";
      for (const [lines, code] of [
        [["RECURRENCE-ID;VALUE=DATE:20300309", guest], "PARTICIPANTS_REFUSED"],
        [
          ["RECURRENCE-ID;VALUE=DATE:20300309", organizer],
          "PARTICIPANTS_REFUSED",
        ],
        [["RECURRENCE-ID;VALUE=DATE:20300309"], undefined],
        [null, "EXCEPTIONS_REFUSED"],
      ] as const) {
        stored({
          due: "2030-03-08T00:00:00",
          timeZone: null,
          recurrenceRule: { frequency: "daily" },
          ...fields,
        });
        const calendars = serveCalendars(env.stalwart);
        calendars.stored = { uid: task.uid, "@type": "Task" };
        calendars.files.set(
          calendars.path,
          ["BEGIN:VTODO", "UID:entry", ...(lines ?? []), "END:VTODO", ""].join(
            "\r\n",
          ),
        );
        if (!lines)
          env.stalwart.dav = () => new Response(null, { status: 502 });
        for (const refused of [
          await update({ title: "x" }),
          await update({ calendar_id: "c2" }),
          await remove(),
        ])
          expect(refused).toBe(code);
        expect(await complete()).toBe(code ?? "REPEATING_TASK_REFUSED");
        expect(!!written()).toBe(!code);
      }
    },
  );

  test("moves no reminder by email", async () => {
    stored({ alerts: mailed });
    expect(await update(due)).toBe("EMAIL_REMINDER_REFUSED");
    expect(await complete()).toBeUndefined();
    stored({ alerts: mailed, due: undefined });
    expect(await complete()).toBe("EMAIL_REMINDER_REFUSED");
    expect(await update({ progress: "in-process" })).toBe(
      "EMAIL_REMINDER_REFUSED",
    );
    expect(written()).toBeUndefined();
    expect(await update({ title: "x" })).toBeUndefined();
  });

  test("moves a task to no ID that is longer than one of a calendar", async () => {
    stored();
    expect(await update({ calendar_id: "eaaaaab" })).toBe("NOT_FOUND");
    expect(written()).toBeUndefined();
  });

  test("deletes a task without scheduling messages", async () => {
    stored();
    expect(
      (await env.call("pim_delete_task", { task_id: "t1" })).structured,
    ).toEqual({ deleted: "t1" });
    expect(written()).toMatchObject({
      destroy: ["t1"],
      sendSchedulingMessages: false,
    });
  });
});
