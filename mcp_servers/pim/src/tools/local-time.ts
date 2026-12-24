import { z } from "zod";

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
