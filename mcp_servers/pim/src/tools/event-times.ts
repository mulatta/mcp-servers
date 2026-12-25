import { z } from "zod";
import {
  dates,
  type EventShape,
  isAllDay,
  isEndInFile,
} from "./event-properties.ts";
import {
  dayMs,
  endInstant,
  toInstant,
  toLocal,
  toSeconds,
  zoneName,
} from "./local-time.ts";

export const times = {
  ...dates.shape,
  start: z.string().nullable().optional(),
  duration: z.string().nullable().optional(),
} satisfies EventShape;

/** What of a stored event says when its occurrences are. */
export const storedTimes = dates.extend({
  duration: times.duration,
  recurrenceOverrides: z
    .record(z.string(), z.object(times))
    .nullable()
    .optional(),
} satisfies EventShape);

type Shown = z.infer<z.ZodObject<typeof times>>;
type Stored = z.infer<typeof storedTimes>;

const isUtc = (zone: string) => zoneName(zone) === zoneName("Etc/UTC");
const lastsWholeDays = ({ duration }: Shown) =>
  !duration || /^P\d[^T]*$/.test(duration);
const isWholeDays = (one: Shown) =>
  (!one.start || one.start.endsWith("T00:00:00")) && lastsWholeDays(one);

const wall = (local: string) => Date.parse(`${local}Z`);
const utc = (instant: number | null) =>
  instant === null ? null : `${toLocal(instant, "UTC")}Z`;

function endOf(
  start: string,
  { duration, iCalendar }: Shown,
  zone: string | null,
  place: string,
) {
  const seconds = toSeconds(duration ?? "");
  if (!duration || seconds === null) return null;
  if (!isEndInFile(iCalendar)) return endInstant(start, duration, place);
  // The duration of an end that the file names is the exact difference, and without a time zone that of two local times.
  return zone
    ? toInstant(start, zone) + seconds * 1000
    : toInstant(toLocal(wall(start) + seconds * 1000, "UTC"), place);
}

/** The days of a date that alone is all-day. Stalwart shows them in the zone of the RECURRENCE-ID. */
function daysOf(date: string, one: Shown, zone: string | null | undefined) {
  const start = `${(one.start ?? date).slice(0, 10)}T00:00:00`;
  const end = wall(start) + (toSeconds(one.duration ?? "P1D") ?? 0) * 1000;
  // calcard 0.3.2 counts the end in a file from midnight in UTC to midnight in the zone of the series.
  const last = isEndInFile(one.iCalendar) ? wall(toLocal(end, zone)) : end;
  const days = Math.max(1, Math.round((last - wall(start)) / dayMs));
  return { start, duration: `P${days}D` };
}

const secondsOf = ({ duration }: Shown) => toSeconds(duration ?? "");

/**
 * Whether `shown` can be a date that was changed alone. Stalwart 0.15.5 names
 * neither that date nor its time zone, but only a changed date that begins
 * within the 26 hours between two time zones and lasts as long can be it.
 */
const canBeChanged = (shown: Shown, { recurrenceOverrides }: Stored) =>
  Object.values(recurrenceOverrides ?? {}).some(
    (one) =>
      one.start &&
      shown.start &&
      Math.abs(wall(one.start) - wall(shown.start)) < 2 * dayMs &&
      (!one.duration || secondsOf(one) === secondsOf(shown)),
  );

/**
 * When an event is, for a person in `reader`. Stalwart 0.15.5 shows an
 * occurrence without a time zone in UTC. It gets the end of a regular date
 * wrong when the clocks change or when the series ends in another time zone
 * than it starts in, and only the stored event has its length then. The length
 * that it shows for a changed date is right.
 */
export function timesOf(
  shown: Shown,
  stored: Stored,
  isOccurrence: boolean,
  reader: string | null,
) {
  const shownStart = shown.start ?? null;
  const shownZone = shown.timeZone ?? null;
  const [date = "", changed] =
    (isOccurrence &&
      shownStart &&
      lastsWholeDays(shown) &&
      Object.entries(stored.recurrenceOverrides ?? {}).find(
        ([date, one]) =>
          isAllDay(one) &&
          wall(one.start ?? date) === toInstant(shownStart, shownZone),
      )) ||
    [];
  const days = changed && daysOf(date, changed, stored.timeZone);
  const start = days?.start ?? shownStart;
  const allDay = !!days || isAllDay(stored);
  const hasZone =
    !days &&
    ((shownZone && !isUtc(shownZone)) ||
      (allDay ? !isWholeDays(shown) : stored.timeZone));
  const zone = hasZone ? shownZone : null;
  const long: Shown =
    days ??
    (allDay || !stored.duration || canBeChanged(shown, stored)
      ? shown
      : stored);
  const place = zone ?? reader;
  const begins = start && place ? toInstant(start, place) : null;
  const ends = start && place ? endOf(start, long, zone, place) : null;
  return {
    begins,
    ends,
    fields: {
      start,
      time_zone: zone,
      duration: long.duration ?? null,
      all_day: allDay && !hasZone,
      utc_start: utc(begins),
      utc_end: utc(ends),
    },
  };
}
