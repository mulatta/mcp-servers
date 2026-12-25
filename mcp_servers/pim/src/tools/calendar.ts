import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Jmap } from "../jmap/client.ts";
import { decodeCursor, nextCursor } from "./cursor.ts";
import { tool } from "./define.ts";
import type { EventShape } from "./event-properties.ts";
import { requireShortId } from "./ids.ts";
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
  start: z.string().nullable().optional(),
  timeZone: z.string().nullable().optional(),
  duration: z.string().nullable().optional(),
  showWithoutTime: z.boolean().nullable().optional(),
  utcStart: z.string().nullable().optional(),
  utcEnd: z.string().nullable().optional(),
  status: z.string().nullable().optional(),
  locations: z
    .record(z.string(), z.object({ name: z.string().nullable().optional() }))
    .nullable()
    .optional(),
  participants: z.record(z.string(), participant).nullable().optional(),
} satisfies EventShape);

function summarizeEvent(event: z.infer<typeof eventSummary>) {
  return {
    event_id: event.id,
    // Stalwart names an event its own base when it is read directly.
    base_event_id:
      event.baseEventId && event.baseEventId !== event.id
        ? event.baseEventId
        : null,
    calendar_ids: trueKeys(event.calendarIds),
    title: event.title ?? null,
    start: event.start ?? null,
    time_zone: event.timeZone ?? null,
    duration: event.duration ?? null,
    all_day: event.showWithoutTime ?? false,
    utc_start: event.utcStart ?? null,
    utc_end: event.utcEnd ?? null,
    status: event.status ?? null,
    locations: Object.values(event.locations ?? {}).flatMap((place) =>
      place.name ? [place.name] : [],
    ),
    participant_count: Object.keys(event.participants ?? {}).length,
  };
}

const foreignDates =
  "An all-day event from another client can show all_day false with time_zone Etc/UTC. It starts at T00:00:00 and lasts whole days.";

// Stalwart's maxExpandedQueryDuration is P52W1D.
const yearMs = 365 * 24 * 60 * 60 * 1000;

export const searchEvents = tool({
  name: "pim_search_events",
  effect: "read",
  description: `List calendar events overlapping a time range (after and before, ISO 8601, at most 365 days apart), earliest first. Recurring events appear once per occurrence, each with its own event_id; base_event_id is the stored event, which is the whole series if it recurs. Tasks are left out, so a page can hold fewer events than limit, or none, and total can count tasks; follow next_cursor to the end. ${foreignDates} Optional calendar_id and text (title, description, location, people). Read details with pim_get_event.`,
  input: {
    after: utcDate,
    before: utcDate,
    calendar_id: id.optional(),
    text: z.string().min(1).max(500).optional(),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
  },
  check: (input) => {
    const span = Date.parse(input.before) - Date.parse(input.after);
    if (span <= 0) return "before must be later than after";
    return span > yearMs
      ? "after and before can be at most 365 days apart"
      : undefined;
  },
  async run(input, { jmap, signal }) {
    const position = decodeCursor("pim_search_events", input);
    const conditions: Record<string, unknown>[] = [
      { after: input.after },
      { before: input.before },
    ];
    if (input.calendar_id) {
      requireShortId(input.calendar_id);
      conditions.push({ inCalendar: input.calendar_id });
    }
    if (input.text) conditions.push({ text: input.text });
    const [query, get] = await jmap.call(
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
      ],
      signal,
    );
    const page = expect(queryPage, query);
    const { list } = expect(getList, get);
    const items = page.ids.flatMap((eventId) => {
      const found = entry(list, eventId);
      if (!found) return [];
      const event = expect(eventSummary, found);
      return event["@type"] === "Event" ? [summarizeEvent(event)] : [];
    });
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
} satisfies EventShape);

const storedEvent = z.object({
  "@type": z.string(),
  id: z.string(),
  start: z.string().optional(),
  duration: z.string().optional(),
  showWithoutTime: z.boolean().nullable().optional(),
  locations: z
    .record(z.string(), z.record(z.string(), z.unknown()))
    .nullable()
    .optional(),
  participants: z.unknown().optional(),
  recurrenceRule: z.record(z.string(), z.unknown()).nullable().optional(),
  recurrenceOverrides: z
    .record(z.string(), z.object({ participants: z.unknown().optional() }))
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
  description: `Read one calendar event by ID (an occurrence ID from pim_search_events also works): summary fields plus UID, description, the recurrence rule of its series, the organizer and the participants. ${foreignDates} A task is NOT_FOUND.`,
  input: { event_id: id },
  async run(input, { jmap, signal }) {
    const { event, stored } = await loadEvent(jmap, signal, input.event_id);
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
      ...summarizeEvent(detail),
      uid: detail.uid ?? null,
      description: detail.description ?? null,
      recurrence_rules: stored.recurrenceRule ? [stored.recurrenceRule] : [],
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
