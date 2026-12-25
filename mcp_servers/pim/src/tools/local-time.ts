import { z } from "zod";

export const dayMs = 24 * 60 * 60 * 1000;

const clocks = new Map<string, Intl.DateTimeFormat>();
function clockOf(zone: string): Intl.DateTimeFormat {
  const known = clocks.get(zone);
  if (known) return known;
  const clock = new Intl.DateTimeFormat("en", {
    timeZone: zone,
    timeZoneName: "longOffset",
  });
  clocks.set(zone, clock);
  return clock;
}

/** The one name of a time zone that has several, such as UTC and Etc/UTC. */
export function zoneName(zone: string): string | undefined {
  try {
    return clockOf(zone).resolvedOptions().timeZone;
  } catch {
    return undefined;
  }
}
export const isTimeZone = (zone: string) => zoneName(zone) !== undefined;

// calcard 0.3.2 drops a zone that it does not know without an error: an offset, an abbreviation, SystemV and any other case of the letters.
const regional = /^(?:utc|(?!systemv\/)[a-z]+\/.+)$/i;
export const timeZone = z
  .string()
  .refine((zone) => regional.test(zone) && isTimeZone(zone), {
    error:
      "unknown IANA time zone. Give a region and a city, such as Asia/Seoul, or Etc/UTC, and no offset or abbreviation",
    abort: true,
  })
  .transform((zone) => zoneName(zone)!);

export const localDateTime = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/, "YYYY-MM-DDTHH:MM:SS");

function offsetAt(instant: number, zone: string): number {
  if (Number.isNaN(new Date(instant).valueOf())) return NaN;
  const shown = clockOf(zone).format(instant);
  const [found, sign, hours = 0, minutes = 0, seconds = 0] =
    /GMT(?:([+-])(\d\d):(\d\d)(?::(\d\d))?)?$/.exec(shown) ?? [];
  if (!found) return NaN;
  const size = Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds);
  return (sign === "-" ? -size : size) * 1000;
}

function instants(local: string, zone: string): number[] {
  const wall = Date.parse(`${local}Z`);
  const offsets = [wall - dayMs, wall + dayMs]
    .map((instant) => offsetAt(instant, zone))
    .filter((offset) => offsetAt(wall - offset, zone) === offset);
  return [...new Set(offsets)].map((offset) => wall - offset);
}

export const happensOnce = (local: string, zone: string) =>
  !isTimeZone(zone) || instants(local, zone).length === 1;

type Zone = string | null | undefined;
const known = (zone: Zone) => (zone && isTimeZone(zone) ? zone : "UTC");

export const toLocal = (instant: number, zone: Zone) =>
  new Date(instant + offsetAt(instant, known(zone)))
    .toISOString()
    .replace(".000Z", "");

export function toSeconds(duration: string): number | null {
  const match =
    /^(-?)P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/.exec(
      duration,
    );
  if (!match) return null;
  const seconds = [604_800, 86_400, 3600, 60, 1].reduce(
    (sum, unit, index) => sum + unit * Number(match[index + 2] ?? 0),
    0,
  );
  return match[1] ? -seconds : seconds;
}

/**
 * The moment of a local time. One without a time zone counts as UTC, and one
 * that the clocks skip or repeat has the offset before the change (RFC 5545 3.3.5).
 */
export function toInstant(local: string, zone: Zone): number {
  const wall = Date.parse(`${local}Z`);
  return (
    instants(local, known(zone))[0] ??
    wall - offsetAt(wall - dayMs, known(zone))
  );
}

/** Whether an end that the calendar file names as a local time (DTEND) stays through a change. */
export function keepsEnd(
  start: string,
  duration: string,
  zone: Zone,
  endZone: Zone,
): boolean {
  const end = toInstant(start, zone) + (toSeconds(duration) ?? 0) * 1000;
  return !endZone || happensOnce(toLocal(end, endZone), endZone);
}

/** The end of a duration after a local start: its days are local, its hours exact (RFC 5545 3.3.6). */
export function endInstant(start: string, duration: string, zone: Zone) {
  const days = (toSeconds(duration.split("T")[0]!) ?? NaN) * 1000;
  const hours = (toSeconds(duration) ?? NaN) * 1000 - days;
  const day = new Date(Date.parse(`${start}Z`) + days);
  const local = Number.isNaN(day.valueOf()) ? "" : day.toISOString();
  const end = toInstant(local.replace(".000Z", ""), zone) + hours;
  return Number.isNaN(new Date(end).valueOf()) ? null : end;
}

export function fromFile(value: unknown) {
  const [, year, month, day, hour, minute, second, utc] =
    /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)(Z?)$/.exec(String(value)) ?? [];
  const local = `${year}-${month}-${day}T${hour}:${minute}:${second}`;
  const date = new Date(`${local}Z`);
  return !Number.isNaN(date.valueOf()) && date.toISOString().startsWith(local)
    ? { local, utc: !!utc }
    : null;
}

// Stalwart 0.15.5 adds the duration to the local start, and stores or finds nothing when the start or the end is not one instant (groupware/src/calendar/expand.rs).
export function isStorable(
  start: string,
  duration: string,
  zone: string | null | undefined,
): boolean {
  if (!zone) return true;
  const end = new Date(
    Date.parse(`${start}Z`) + (toSeconds(duration) ?? 0) * 1000,
  );
  return (
    !Number.isNaN(end.valueOf()) &&
    happensOnce(start, zone) &&
    happensOnce(end.toISOString().slice(0, 19), zone)
  );
}
