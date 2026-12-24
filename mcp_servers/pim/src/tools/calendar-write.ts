import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Jmap } from "../jmap/client.ts";
import { loadEvent } from "./calendar.ts";
import { findFiles } from "./calendar-entry.ts";
import { createEntry, incompleteFile } from "./calendar-entry.ts";
import { type Settings, tool } from "./define.ts";
import {
  type EventFields,
  isAllDay,
  isDate,
  untranslated,
  writeAsDates,
} from "./event-properties.ts";
import { requireShortId } from "./ids.ts";
import { isStorable, localDateTime, timeZone, zoneName } from "./local-time.ts";
import { zoneNote, zoneRule } from "./person-zone.ts";
import {
  keepsSeries,
  movedStarts,
  plannedStarts,
  recurrence,
  ruleProblem,
  findsLastDate,
  seriesFacts,
  toRule,
} from "./recurrence.ts";
import {
  createReminders,
  reminders,
  replaceReminders,
  sendsEmail,
} from "./reminders.ts";
import { changesSomething, id } from "./schema.ts";
import { afterWrite, single } from "./set.ts";

const duration = z
  .string()
  .regex(/^P(?:\d+W|(?:\d+D)?(?:T(?=\d)(?:\d+H)?(?:\d+M)?(?:\d+S)?)?)$/)
  .refine(
    (value) => /[1-9]/.test(value),
    "a duration longer than zero, such as PT15M. The mail server loses a zero and lets the event last until midnight",
  );
const text = z.string().max(100_000);

// All-day events float: they start at midnight wherever the reader is and
// last whole days.
const wholeDays = (input: {
  start?: string | undefined;
  duration?: string | undefined;
}) =>
  (input.start === undefined || input.start.endsWith("T00:00:00")) &&
  (input.duration === undefined || /^P\d[^T]*$/.test(input.duration));
const wholeDaysRule =
  "all_day needs a start at T00:00:00 and a duration of whole days, such as P1D";
const noZoneRule = "Leave time_zone out of an all_day event";

const locations = (name: string | null | undefined) =>
  name ? { l1: { "@type": "Location", name } } : null;

const limits =
  "event_id can be any ID from pim_search_events or pim_get_event. Events with participants are refused (PARTICIPANTS_REFUSED), because no scheduling messages are sent and the other people would keep the old version. An all-day series is also refused when its calendar file cannot be read (EXCEPTIONS_REFUSED), because only the file shows whether one of its dates has participants. A single occurrence of a recurring event is refused (OCCURRENCE_REFUSED); its base_event_id names the whole series.";

const repeating =
  "recurrence takes a frequency (daily, weekly, monthly or yearly), an interval (every 2 weeks: weekly and 2), and count or until (the last date, YYYY-MM-DD). by_day names weekdays for weekly (mo, we), and numbered ones for monthly too (2tu is the second Tuesday, -1fr the last Friday). by_month_day names days for monthly (15, -1 is the last day). start must be on a day that they name. A month without the day is skipped. A series is refused when one of its dates would start or end at a local time that a clock change skips or repeats (CLOCK_CHANGE_REFUSED). A series is stored with a count, also when until is given. Without count and until it gets every date that the mail server can show: at most 3000, which is 8 years of daily or 57 years of weekly dates, and none after 130 years. The result holds the count as dates, and last_date: tell the person when a series ends that they wanted without an end. unconfirmed_dates: true means that the series is stored, but that a search did not find its last date: look with pim_search_events before you say that it is there.";
const reminding =
  "reminders lists minutes before the start (0 to 40320), shown on the person's devices and never sent by email.";
const clocksRule =
  "The clocks of time_zone change so that start, or start plus duration, comes twice or never, and the mail server would lose the event. Give the start in UTC, with time_zone Etc/UTC";

/** The time zone of a new event. An all-day event has none. */
const zoneOf = (
  input: { all_day: boolean; time_zone?: string | undefined },
  { timeZone }: Settings,
) => (input.all_day ? null : (input.time_zone ?? timeZone));

export const createEvent = tool({
  name: "pim_create_event",
  effect: "change",
  description: (settings) =>
    `Create a calendar event without participants. start is local time (YYYY-MM-DDTHH:MM:SS) in time_zone; duration is ISO 8601 (PT1H, P1D). ${zoneNote(settings, " unless all_day")} all_day events start at T00:00:00, last whole days and take no time_zone. ${repeating} ${reminding} Not idempotent: on WRITE_OUTCOME_UNKNOWN, search the time range before retrying. ${incompleteFile} Nobody is invited or told.`,
  input: {
    calendar_id: id,
    title: z.string().min(1).max(1000),
    start: localDateTime,
    duration,
    time_zone: timeZone.optional(),
    all_day: z.boolean().default(false),
    description: text.optional(),
    location: z.string().min(1).max(1000).optional(),
    recurrence: recurrence.optional(),
    reminders: reminders.optional(),
  },
  check(input, settings) {
    const zone = zoneOf(input, settings);
    if (!input.all_day && !zone) return zoneRule;
    if (input.all_day && !wholeDays(input)) return wholeDaysRule;
    if (input.all_day && input.time_zone) return noZoneRule;
    if (!input.recurrence && !isStorable(input.start, input.duration, zone))
      return clocksRule;
    return input.recurrence && ruleProblem(input.recurrence);
  },
  async run(input, context) {
    requireShortId(input.calendar_id);
    const zone = zoneOf(input, context.settings);
    const starts =
      input.recurrence && plannedStarts(input.recurrence, { ...input, zone });
    return createEntry(
      context,
      {
        "@type": "Event",
        calendarIds: { [input.calendar_id]: true },
        title: input.title,
        start: input.start,
        timeZone: zone,
        duration: input.duration,
        showWithoutTime: input.all_day,
        ...(input.all_day ? writeAsDates({}, "vevent", ["start"]) : {}),
        ...(input.description !== undefined
          ? { description: input.description }
          : {}),
        ...(input.location ? { locations: locations(input.location) } : {}),
        ...(input.recurrence && starts
          ? { recurrenceRule: toRule(input.recurrence, starts) }
          : {}),
        ...createReminders(input.reminders ?? []),
      },
      starts,
    );
  },
});

const nobody = z.record(z.string(), z.never()).nullable().optional();

type Stored = Awaited<ReturnType<typeof loadEvent>>["stored"];

// Stalwart 0.15.5 leaves a RECURRENCE-ID without a time out of recurrenceOverrides, so only the calendar file shows a date of an all-day series that was changed alone.
const beginsWithDate = ({ iCalendar }: Stored) =>
  !!untranslated(iCalendar, "recurrence-id");
const repeats = (stored: Stored) =>
  !!stored.recurrenceRule ||
  Object.keys(stored.recurrenceOverrides ?? {}).length > 0;
const hidesDates = (stored: Stored) =>
  beginsWithDate(stored) || (repeats(stored) && isAllDay(stored));

/** The files that can hold the event, because JMAP does not say which calendar file is its own. */
async function readFiles(
  jmap: Jmap,
  signal: AbortSignal,
  { uid }: Stored,
): Promise<string[]> {
  const texts: string[] = [];
  try {
    if (uid)
      for await (const { text } of findFiles(jmap, signal, "VEVENT", uid))
        texts.push(text);
  } catch {
    throw new SafeError("EXCEPTIONS_REFUSED");
  }
  if (!texts.length) throw new SafeError("EXCEPTIONS_REFUSED");
  return texts;
}

const hasChangedDate = (file: string) => /^RECURRENCE-ID/m.test(file);

// An alarm that sends mail has attendees too, and they are not invited.
const hasGuests = (file: string) =>
  file
    .split(/^BEGIN:VALARM/m)
    .map((part, index) => (index ? part.split(/^END:VALARM/m)[1] : part))
    .some((part) => /^(?:ATTENDEE|ORGANIZER)/m.test(part ?? ""));

async function loadWritable(jmap: Jmap, signal: AbortSignal, eventId: string) {
  const { stored, isOccurrence } = await loadEvent(jmap, signal, eventId);
  const versions = [stored, ...Object.values(stored.recurrenceOverrides ?? {})];
  if (versions.some((one) => !nobody.safeParse(one.participants).success))
    throw new SafeError("PARTICIPANTS_REFUSED");
  if (isOccurrence) throw new SafeError("OCCURRENCE_REFUSED");
  const files = hidesDates(stored) ? await readFiles(jmap, signal, stored) : [];
  if (files.some(hasGuests)) throw new SafeError("PARTICIPANTS_REFUSED");
  return { stored, hidesChangedDate: files.some(hasChangedDate) };
}

const isOnlyName = (place: Record<string, unknown>) =>
  Object.keys(place).every((key) => key === "@type" || key === "name");

export const updateEvent = tool({
  name: "pim_update_event",
  effect: "change",
  description: `Change fields of a calendar event; only the given fields change, and null clears description or location. calendar_id moves it to another calendar. An all-day event, stored or made with all_day, needs a start at T00:00:00, a duration of whole days and no time_zone (ALL_DAY_REFUSED). location is refused when the event has several, or one with more than a name (LOCATION_REFUSED). start, time_zone, all_day and recurrence are refused for a series in which single dates were cancelled, changed or added (EXCEPTIONS_REFUSED), because those dates would not move with it. ${repeating} recurrence replaces the whole rule, and the result holds the old one as replaced_recurrence_rule; null keeps only the first date. A new start, time_zone or all_day needs a recurrence in the same call (RECURRENCE_REFUSED), unless the stored rule has a count and fits. A start or an end at a local time that the clocks skip or repeat is refused (TIME_REFUSED). ${reminding} The list replaces the reminders of this kind, and [] removes them. Reminders of other kinds stay, and the result names them in other_reminders. A date that was changed alone keeps its own reminders. An event with a reminder by email keeps its times, recurrence and reminders (EMAIL_REMINDER_REFUSED), because the mail server would send that mail at the new time. ${limits}`,
  input: {
    event_id: id,
    calendar_id: id.optional(),
    title: z.string().min(1).max(1000).optional(),
    start: localDateTime.optional(),
    duration: duration.optional(),
    time_zone: timeZone.nullable().optional(),
    all_day: z.boolean().optional(),
    description: text.nullable().optional(),
    location: z.string().min(1).max(1000).nullable().optional(),
    recurrence: recurrence.nullable().optional(),
    reminders: reminders.optional(),
  },
  check(input) {
    if (input.all_day && !wholeDays(input)) return wholeDaysRule;
    if (input.all_day && input.time_zone) return noZoneRule;
    return (
      (input.recurrence && ruleProblem(input.recurrence)) ??
      changesSomething("event_id")(input)
    );
  },
  idempotent: true,
  async run(input, context) {
    if (input.calendar_id !== undefined) requireShortId(input.calendar_id);
    const { jmap, signal, attempt } = context;
    const { stored, hidesChangedDate } = await loadWritable(
      jmap,
      signal,
      input.event_id,
    );
    const given = (...changes: unknown[]) =>
      changes.some((change) => change !== undefined);
    const moves = given(input.start, input.time_zone, input.all_day);
    const overrides = Object.values(stored.recurrenceOverrides ?? {});
    if (
      beginsWithDate(stored) ||
      ((moves || given(input.recurrence)) &&
        (overrides.length > 0 || hidesChangedDate))
    )
      throw new SafeError("EXCEPTIONS_REFUSED");
    if (
      [stored, ...overrides].some(({ alerts }) => sendsEmail(alerts)) &&
      (moves || given(input.duration, input.recurrence, input.reminders))
    )
      throw new SafeError("EMAIL_REMINDER_REFUSED");
    const dates = ["start", "duration"].filter((name) =>
      isDate(stored.iCalendar, name),
    );
    const allDay = input.all_day ?? isAllDay(stored);
    if (
      allDay &&
      (moves || given(input.duration)) &&
      (input.time_zone ||
        !wholeDays({
          start: input.start ?? stored.start,
          duration: input.duration ?? stored.duration ?? "PT0S",
        }))
    )
      throw new SafeError("ALL_DAY_REFUSED");
    const rule = stored.recurrenceRule;
    const start = input.start ?? stored.start;
    const times = {
      start: start ?? "",
      duration: input.duration ?? stored.duration ?? "PT0S",
      zone: allDay
        ? null
        : input.time_zone === undefined
          ? stored.timeZone
          : input.time_zone,
    };
    const once = input.recurrence === null || (!input.recurrence && !rule);
    if (
      (moves || given(input.duration) || input.recurrence) &&
      (!start || (once && !isStorable(start, times.duration, times.zone)))
    )
      throw new SafeError("TIME_REFUSED");
    if (
      input.recurrence &&
      times.zone &&
      stored.endTimeZone &&
      zoneName(stored.endTimeZone) !== zoneName(times.zone)
    )
      throw new SafeError("RECURRENCE_REFUSED");
    let starts: string[] | undefined;
    if (input.recurrence)
      starts = plannedStarts(input.recurrence, times, rule?.firstDayOfWeek);
    else if (rule && input.recurrence === undefined) {
      if (moves) starts = movedStarts(rule, times);
      else
        keepsSeries(
          rule,
          times,
          input.duration !== undefined,
          Object.entries(stored.recurrenceOverrides ?? {}).flatMap(
            ([start, { excluded }]) => (excluded ? [start] : []),
          ),
        );
    }
    const places = Object.values(stored.locations ?? {});
    if (
      input.location !== undefined &&
      (places.length > 1 || !places.every(isOnlyName))
    )
      throw new SafeError("LOCATION_REFUSED");
    const reminded =
      input.reminders && replaceReminders(stored.alerts, input.reminders);
    const patch: EventFields & Record<`iCalendar/${string}`, unknown> = {
      ...reminded?.patch,
    };
    if (input.calendar_id !== undefined)
      patch.calendarIds = { [input.calendar_id]: true };
    if (input.title !== undefined) patch.title = input.title;
    if (input.start !== undefined) patch.start = input.start;
    if (input.duration !== undefined) patch.duration = input.duration;
    if (input.time_zone !== undefined) patch.timeZone = input.time_zone;
    if (input.all_day !== undefined) {
      patch.showWithoutTime = input.all_day;
      if (input.all_day) {
        patch.timeZone = null;
        if (stored.endTimeZone) patch.endTimeZone = null;
        Object.assign(patch, writeAsDates(stored, "vevent", ["start"]));
        // Without its old form, the end is written as a duration.
        if (stored.iCalendar?.convertedProperties?.duration)
          patch["iCalendar/convertedProperties/duration"] = null;
      }
      // A time that is stored beside VALUE=DATE is lost.
      else
        for (const name of dates)
          patch[`iCalendar/convertedProperties/${name}`] = null;
    }
    if (input.description !== undefined) patch.description = input.description;
    if (input.location !== undefined)
      patch.locations = locations(input.location);
    if (input.recurrence !== undefined)
      patch.recurrenceRule =
        input.recurrence && starts
          ? toRule(input.recurrence, starts, rule?.firstDayOfWeek)
          : null;
    const [result] = await jmap.call(
      ["calendars"],
      [
        [
          "CalendarEvent/set",
          {
            update: { [stored.id]: patch },
            sendSchedulingMessages: false,
          },
        ],
      ],
      signal,
      { attempt },
    );
    single(result, "updated", stored.id);
    return afterWrite(
      context,
      {
        event_id: input.event_id,
        ...(starts && seriesFacts(starts)),
        ...(input.recurrence !== undefined && rule
          ? { replaced_recurrence_rule: rule }
          : {}),
        ...(reminded?.kept.length ? { other_reminders: reminded.kept } : {}),
      },
      starts
        ? {
            unconfirmed_dates: (bounded) =>
              findsLastDate(jmap, bounded, stored.id, starts),
          }
        : {},
    );
  },
});

export const deleteEvent = tool({
  name: "pim_delete_event",
  effect: "destroy",
  description: `Delete a calendar event, including every occurrence if it recurs. ${limits}`,
  input: { event_id: id },
  idempotent: true,
  async run(input, { jmap, signal, attempt }) {
    const { stored } = await loadWritable(jmap, signal, input.event_id);
    const [result] = await jmap.call(
      ["calendars"],
      [
        [
          "CalendarEvent/set",
          { destroy: [stored.id], sendSchedulingMessages: false },
        ],
      ],
      signal,
      { attempt },
    );
    single(result, "destroyed", stored.id);
    return { deleted: input.event_id };
  },
});
