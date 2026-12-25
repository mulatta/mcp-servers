import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Jmap } from "../jmap/client.ts";
import { decodeCursor, nextCursor } from "./cursor.ts";
import { tool } from "./define.ts";
import { dates, type EventShape } from "./event-properties.ts";
import { storedTimes, times, timesOf } from "./event-times.ts";
import { requireShortId } from "./ids.ts";
import { timeZone, toLocal } from "./local-time.ts";
import { zoneNote, zoneRule } from "./person-zone.ts";
import { storedRule } from "./recurrence.ts";
import { alerts, readReminders } from "./reminders.ts";
import {
  entry,
  expect,
  getList,
  id,
  queryPage,
  trueKeys,
  utcDate,
} from "./schema.ts";

const calendar = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable().optional(),
  color: z.string().nullable().optional(),
  isDefault: z.boolean().optional(),
  sortOrder: z.number().int().optional(),
});

export const listCalendars = tool({
  name: "pim_list_calendars",
  effect: "read",
  description:
    "List the account's calendars with their IDs, names, colours and which one is the default.",
  input: {},
  async run(_input, { jmap, signal }) {
    const [result] = await jmap.call(
      ["calendars"],
      [
        [
          "Calendar/get",
          {
            ids: null,
            properties: [
              "name",
              "description",
              "color",
              "isDefault",
              "sortOrder",
            ],
          },
        ],
      ],
      signal,
    );
    return {
      items: expect(z.object({ list: z.array(calendar) }), result)
        .list.toSorted((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
        .map((entry) => ({
          calendar_id: entry.id,
          name: entry.name,
          description: entry.description ?? null,
          color: entry.color ?? null,
          is_default: entry.isDefault ?? false,
        })),
    };
  },
});

const participant = z.object({
  name: z.string().nullable().optional(),
  calendarAddress: z.string().nullable().optional(),
  email: z.string().nullable().optional(),
  roles: z.record(z.string(), z.boolean()).nullable().optional(),
  participationStatus: z.string().nullable().optional(),
} satisfies EventShape);
const eventSummary = z.object({
  "@type": z.string(),
  id: z.string(),
  baseEventId: z.string().nullable().optional(),
  calendarIds: z.record(z.string(), z.boolean()).nullable(),
  title: z.string().nullable().optional(),
  ...times,
  status: z.string().nullable().optional(),
  locations: z
    .record(z.string(), z.object({ name: z.string().nullable().optional() }))
    .nullable()
    .optional(),
  participants: z.record(z.string(), participant).nullable().optional(),
} satisfies EventShape);

function summarizeEvent(
  event: z.infer<typeof eventSummary>,
  { fields }: ReturnType<typeof timesOf>,
) {
  return {
    event_id: event.id,
    // Stalwart names an event its own base when it is read directly.
    base_event_id:
      event.baseEventId && event.baseEventId !== event.id
        ? event.baseEventId
        : null,
    calendar_ids: trueKeys(event.calendarIds),
    title: event.title ?? null,
    ...fields,
    status: event.status ?? null,
    locations: Object.values(event.locations ?? {}).flatMap((place) =>
      place.name ? [place.name] : [],
    ),
    participant_count: Object.keys(event.participants ?? {}).length,
  };
}

// Stalwart 0.15.5 takes an event without a time zone for one in UTC, at most 14 hours off. It adds the difference of two local times to the start of a series, so an end is off by up to the 26 hours between two time zones and the hour of a clock change.
const hourMs = 60 * 60 * 1000;
const startsOff = 14 * hourMs;
const endsOff = 27 * hourMs;
const utcSecond = (seconds: number) => `${toLocal(seconds * 1000, "UTC")}Z`;

// Stalwart's maxExpandedQueryDuration is P52W1D.
const yearMs = 365 * 24 * 60 * 60 * 1000;

export const searchEvents = tool({
  name: "pim_search_events",
  effect: "read",
  description: (settings) =>
    `List calendar events overlapping a time range (after and before, ISO 8601 with an offset, at most 365 days apart), earliest first. ${zoneNote(settings)} All-day events have no time zone of their own, so it decides when their day begins and ends: with another zone, such an event is missing or extra near the ends of the range. Recurring events appear once per occurrence, each with its own event_id; base_event_id is the stored event, which is the whole series if it recurs. The mail server searches a wider range, and tasks and events outside the range are then left out. A page can therefore hold fewer events than limit, or none, and total is the number before that, so count the items instead; follow next_cursor to the end. Each page is sorted by start, but an event at the end of a page can start later than the first one of the next page. An event whose calendar file has no end is shown until 23:59:59. An all-day event starts at T00:00:00, lasts whole days and has time_zone null. Optional calendar_id and text (title, description, location, people). text matches a series as a whole, so an occurrence is also listed when only another date of its series has the words. Read details with pim_get_event.`,
  input: {
    after: utcDate,
    before: utcDate,
    time_zone: timeZone.optional(),
    calendar_id: id.optional(),
    text: z.string().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
  },
  check: (input, settings) => {
    const span = Date.parse(input.before) - Date.parse(input.after);
    if (span <= 0) return "before must be later than after";
    if (span > yearMs) return "after and before can be at most 365 days apart";
    return (input.time_zone ?? settings.timeZone) ? undefined : zoneRule;
  },
  async run(given, { jmap, settings, signal }) {
    const reader = given.time_zone ?? settings.timeZone!;
    const input = { ...given, time_zone: reader };
    const position = decodeCursor("pim_search_events", input);
    const after = Date.parse(input.after);
    const before = Date.parse(input.before);
    const conditions: Record<string, unknown>[] = [
      { after: utcSecond(Math.floor((after - endsOff) / 1000)) },
      { before: utcSecond(Math.ceil((before + startsOff) / 1000)) },
    ];
    if (input.calendar_id) {
      requireShortId(input.calendar_id);
      conditions.push({ inCalendar: input.calendar_id });
    }
    if (input.text) conditions.push({ text: input.text });
    const [query, get, base] = await jmap.call(
      ["calendars"],
      [
        [
          "CalendarEvent/query",
          {
            filter: { operator: "AND", conditions },
            sort: [{ property: "start", isAscending: true }],
            expandRecurrences: true,
            position,
            limit: input.limit,
            calculateTotal: true,
          },
        ],
        [
          "CalendarEvent/get",
          {
            "#ids": {
              resultOf: "c0",
              name: "CalendarEvent/query",
              path: "/ids",
            },
            properties: Object.keys(eventSummary.shape),
          },
        ],
        [
          "CalendarEvent/get",
          {
            "#ids": {
              resultOf: "c1",
              name: "CalendarEvent/get",
              path: "/list/*/baseEventId",
            },
            properties: ["id", ...Object.keys(storedTimes.shape)],
          },
        ],
      ],
      signal,
    );
    const page = expect(queryPage, query);
    const { list } = expect(getList, get);
    const series = expect(getList, base).list;
    const items = page.ids
      .flatMap((eventId) => {
        const found = entry(list, eventId);
        if (!found) return [];
        const event = expect(eventSummary, found);
        if (event["@type"] !== "Event") return [];
        const stored = entry(series, event.baseEventId ?? event.id);
        const times = timesOf(
          event,
          expect(storedTimes, stored ?? event),
          true,
          reader,
        );
        return [{ event, times }];
      })
      .filter(
        ({ times: { begins, ends } }) =>
          begins === null ||
          (begins < before && ((ends ?? begins) > after || begins >= after)),
      )
      .sort((a, b) => (a.times.begins ?? 0) - (b.times.begins ?? 0))
      .map(({ event, times }) => summarizeEvent(event, times));
    return {
      items,
      total: page.total ?? null,
      next_cursor: nextCursor(
        "pim_search_events",
        input,
        page.position,
        page.ids.length,
        page.total,
      ),
    };
  },
});

const eventDetail = eventSummary.extend({
  uid: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  organizerCalendarAddress: z.string().nullable().optional(),
  alerts,
} satisfies EventShape);

const storedEvent = z.object({
  "@type": z.string(),
  id: z.string(),
  uid: z.string().nullable().optional(),
  ...dates.shape,
  start: z.string().optional(),
  duration: z.string().optional(),
  endTimeZone: z.string().nullable().optional(),
  locations: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .nullable()
    .optional(),
  participants: z.unknown().optional(),
  alerts,
  recurrenceRule: storedRule.nullable().optional(),
  recurrenceOverrides: z
    .record(
      z.string(),
      z.object({
        ...times,
        excluded: z.boolean().optional(),
        participants: z.unknown().optional(),
        alerts,
      }),
    )
    .nullable()
    .optional(),
} satisfies EventShape);

const namedEvent = z.object({
  baseEventId: z.string(),
  recurrenceId: z.string().nullable().optional(),
} satisfies EventShape);

// Stalwart refuses writes to the IDs of an expanded query; only baseEventId is writable.
export async function loadEvent(
  jmap: Jmap,
  signal: AbortSignal,
  eventId: string,
) {
  const [named, base] = await jmap.call(
    ["calendars"],
    [
      [
        "CalendarEvent/get",
        {
          ids: [eventId],
          properties: Object.keys({
            ...eventDetail.shape,
            ...namedEvent.shape,
          }),
        },
      ],
      [
        "CalendarEvent/get",
        {
          "#ids": {
            resultOf: "c0",
            name: "CalendarEvent/get",
            path: "/list/*/baseEventId",
          },
          properties: Object.keys(storedEvent.shape),
        },
      ],
    ],
    signal,
  );
  const event = entry(expect(getList, named).list, eventId);
  if (!event) throw new SafeError("NOT_FOUND");
  const { baseEventId, recurrenceId } = expect(namedEvent, event);
  const found = entry(expect(getList, base).list, baseEventId);
  if (!found) throw new SafeError("NOT_FOUND");
  const stored = expect(storedEvent, found);
  if (stored["@type"] !== "Event") throw new SafeError("NOT_FOUND");
  return {
    event,
    stored,
    isOccurrence: baseEventId !== eventId && !!recurrenceId,
  };
}

const address = (person: z.infer<typeof participant>) =>
  (person.email ?? person.calendarAddress)?.replace(/^mailto:/i, "") ?? null;

export const getEvent = tool({
  name: "pim_get_event",
  effect: "read",
  description: `Read one calendar event by ID (an occurrence ID from pim_search_events also works): summary fields plus UID, description, the recurrence rule of its series, the reminders, the organizer and the participants. A reminder has an action (display, email or another one), minutes_before_start, and the stored trigger, which also shows one that is not whole minutes before the start. other_properties lists what else it has: repeat: 2 and duration: PT5M bring it back twice, 5 minutes apart. The mail server sends an email reminder as mail. An all-day event starts at T00:00:00, lasts whole days and has time_zone, utc_start and utc_end null, because each time zone has that day at another moment. A task is NOT_FOUND.`,
  input: { event_id: id },
  async run(input, { jmap, signal }) {
    const { event, stored, isOccurrence } = await loadEvent(
      jmap,
      signal,
      input.event_id,
    );
    const detail = expect(eventDetail, event);
    const people = Object.values(detail.participants ?? {});
    const host = detail.organizerCalendarAddress;
    const organizer =
      host &&
      address(
        people.find(
          (person) => person.email && person.calendarAddress === host,
        ) ?? { calendarAddress: host },
      );
    return {
      ...summarizeEvent(detail, timesOf(detail, stored, isOccurrence, null)),
      uid: detail.uid ?? null,
      description: detail.description ?? null,
      recurrence_rules: stored.recurrenceRule ? [stored.recurrenceRule] : [],
      reminders: readReminders(detail.alerts),
      organizer: organizer ?? null,
      participants: people.map((person) => ({
        name: person.name ?? null,
        email: address(person),
        roles: trueKeys(person.roles),
        participation_status: person.participationStatus ?? null,
      })),
    };
  },
});
