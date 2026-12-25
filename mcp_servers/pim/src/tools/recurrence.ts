import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Jmap } from "../jmap/client.ts";
import type { EventFields, EventShape } from "./event-properties.ts";
import { dayMs, happensOnce, isStorable } from "./local-time.ts";
import { expect, getList } from "./schema.ts";

const weekdays = ["su", "mo", "tu", "we", "th", "fr", "sa"] as const;

// Stalwart 0.15.5 stores 3000 occurrences of an event, and the time that they span as 32-bit seconds (136 years).
const mostDates = 3000;
const mostYears = 130;

export const recurrence = z.strictObject({
  frequency: z.enum(["daily", "weekly", "monthly", "yearly"]),
  interval: z.number().int().min(1).max(999).optional(),
  by_day: z
    .array(
      z
        .string()
        .regex(
          /^([1-5]|-[1-4])?(su|mo|tu|we|th|fr|sa)$/,
          "a weekday such as mo, or for monthly 1mo to 5mo and -1mo to -4mo",
        ),
    )
    .min(1)
    .max(63)
    .optional(),
  by_month_day: z
    .array(
      z
        .number()
        .int()
        .min(-31)
        .max(31)
        .refine((day) => day !== 0, "a day of the month is never 0"),
    )
    .min(1)
    .max(62)
    .optional(),
  count: z.number().int().min(1).max(mostDates).optional(),
  until: z.iso.date().optional(),
});
export type Recurrence = z.infer<typeof recurrence>;

export const storedRule = z.looseObject({
  until: z.string().optional(),
  firstDayOfWeek: z.string().optional(),
} satisfies EventShape);
type StoredRule = z.infer<typeof storedRule>;

export function ruleProblem(rule: Recurrence): string | undefined {
  const { frequency, by_day, by_month_day } = rule;
  if (rule.count && rule.until) return "Give count or until, not both";
  if (by_day && by_month_day) return "Give by_day or by_month_day, not both";
  if (by_day && frequency !== "weekly" && frequency !== "monthly")
    return "by_day needs the frequency weekly or monthly";
  if (by_day?.some((day) => day.length > 2) && frequency !== "monthly")
    return "A number in by_day needs the frequency monthly";
  return by_month_day && frequency !== "monthly"
    ? "by_month_day needs the frequency monthly"
    : undefined;
}

const asDate = (instant: number) => new Date(instant).toISOString();

function namedDay(rule: Recurrence, first: Date): (date: Date) => boolean {
  const weekday = (date: Date) => weekdays[date.getUTCDay()]!;
  const { by_day, by_month_day } = rule;
  if (by_day || by_month_day)
    return (date) => {
      const day = date.getUTCDate();
      const length = new Date(
        Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0),
      ).getUTCDate();
      const name = weekday(date);
      return by_day
        ? by_day.includes(name) ||
            by_day.includes(`${Math.ceil(day / 7)}${name}`) ||
            by_day.includes(`-${Math.ceil((length - day + 1) / 7)}${name}`)
        : by_month_day!.some((n) => n === day || n === day - length - 1);
    };
  if (rule.frequency === "daily") return () => true;
  if (rule.frequency === "weekly")
    return (date) => weekday(date) === weekday(first);
  return (date) =>
    date.getUTCDate() === first.getUTCDate() &&
    (rule.frequency === "monthly" ||
      date.getUTCMonth() === first.getUTCMonth());
}

/** The local starts that the rule names, one more than fits if it names more. */
function startsOf(rule: Recurrence, start: string, weekStart = "mo"): string[] {
  const first = new Date(`${start.slice(0, 10)}T00:00:00Z`);
  const shift = 4 - weekdays.findIndex((day) => day === weekStart);
  const period = {
    daily: (date: Date) => date.getTime() / dayMs,
    weekly: (date: Date) => Math.floor((date.getTime() / dayMs + shift) / 7),
    monthly: (date: Date) => date.getUTCFullYear() * 12 + date.getUTCMonth(),
    yearly: (date: Date) => date.getUTCFullYear(),
  }[rule.frequency];
  const isNamed = namedDay(rule, first);
  const end = new Date(first).setUTCFullYear(
    first.getUTCFullYear() + mostYears,
  );
  const starts: string[] = [];
  for (let day = first.getTime(); day <= end; day += dayMs) {
    const date = new Date(day);
    const name = asDate(day).slice(0, 10);
    if (rule.until && name > rule.until) return starts;
    if (
      (period(date) - period(first)) % (rule.interval ?? 1) === 0 &&
      isNamed(date)
    )
      starts.push(name + start.slice(10));
    if (starts.length === (rule.count ?? mostDates + 1)) return starts;
  }
  return starts;
}

export interface Times {
  start: string;
  duration: string;
  zone: string | null | undefined;
}

function refuseClockChanges(starts: string[], { duration, zone }: Times) {
  const clash = starts.find((start) => !isStorable(start, duration, zone));
  if (clash)
    throw new SafeError("CLOCK_CHANGE_REFUSED", { date: clash.slice(0, 10) });
}

/** Every local start of the series, or why it cannot be written. */
export function plannedStarts(
  rule: Recurrence,
  times: Times,
  weekStart?: string,
): string[] {
  const starts = startsOf(rule, times.start, weekStart);
  if (starts[0] !== times.start) throw new SafeError("RECURRENCE_REFUSED");
  const end = Number(times.start.slice(0, 4)) + mostYears;
  if (
    rule.count
      ? starts.length < rule.count
      : rule.until &&
        (starts.length > mostDates ||
          rule.until > `${end}${times.start.slice(4, 10)}`)
  )
    throw new SafeError("RECURRENCE_TOO_LONG");
  const stored = starts.slice(0, mostDates);
  refuseClockChanges(stored, times);
  return stored;
}

const translated = z.looseObject({
  until: z.string().optional(),
  byDay: z
    .array(z.object({ day: z.string(), nthOfPeriod: z.number().optional() }))
    .optional(),
});

/** A stored rule as input; undefined if it has parts that the input lacks. */
function fromRule(rule: StoredRule): Recurrence | undefined {
  const { data } = translated.safeParse(rule);
  if (!data) return undefined;
  const {
    "@type": _type,
    firstDayOfWeek: _first,
    until,
    byDay,
    byMonthDay,
    ...same
  } = data;
  const input = recurrence.safeParse({
    ...same,
    until: until?.slice(0, 10),
    by_day: byDay?.map(({ day, nthOfPeriod = "" }) => `${nthOfPeriod}${day}`),
    by_month_day: byMonthDay,
  });
  return input.success && !ruleProblem(input.data) ? input.data : undefined;
}

/** The starts of a stored series after it moved. */
export function movedStarts(rule: StoredRule, times: Times): string[] {
  const known = fromRule(rule);
  if (!known?.count) throw new SafeError("RECURRENCE_REFUSED");
  return plannedStarts(known, times, rule.firstDayOfWeek);
}

const startsAtOneTime = (rule: StoredRule) =>
  recurrence.shape.frequency.safeParse(rule.frequency).success &&
  !rule.byHour &&
  !rule.byMinute &&
  !rule.bySecond;

/** Checks a change that leaves the starts of a stored series alone. */
export function keepsSeries(
  rule: StoredRule,
  times: Times,
  newDuration: boolean,
  cancelled: string[],
) {
  if (rule.until && times.zone && !happensOnce(rule.until, times.zone))
    throw new SafeError("RECURRENCE_REFUSED");
  if (!newDuration || !times.zone) return;
  const known = fromRule(rule);
  if (!known && !startsAtOneTime(rule))
    throw new SafeError("RECURRENCE_REFUSED");
  // Every date stands in for those of a rule that the input cannot express.
  const starts = startsOf(
    known ?? { frequency: "daily", until: rule.until?.slice(0, 10) },
    times.start,
    rule.firstDayOfWeek,
  ).slice(0, mostDates);
  refuseClockChanges(
    starts.filter((start) => !cancelled.includes(start)),
    times,
  );
}

function dayNames(names: string[]) {
  // calcard 0.3.2 keeps only the dates that both kinds name when a rule mixes "mo" and "1fr".
  const mixed = names.some((name) => name.length > 2);
  const all = names.flatMap((name) =>
    mixed && name.length === 2
      ? [1, 2, 3, 4, 5].map((n) => `${n}${name}`)
      : name,
  );
  return [...new Set(all)].map((name) => ({
    "@type": "NDay",
    day: name.slice(-2),
    ...(name.length > 2 ? { nthOfPeriod: Number(name.slice(0, -2)) } : {}),
  }));
}

// calcard 0.3.2 compares the UNTIL in UTC with local starts, while a count means the same to every client.
export const toRule = (
  rule: Recurrence,
  starts: string[],
  weekStart?: string,
): EventFields => ({
  "@type": "RecurrenceRule",
  frequency: rule.frequency,
  ...(rule.interval ? { interval: rule.interval } : {}),
  ...(rule.by_day ? { byDay: dayNames(rule.by_day) } : {}),
  ...(rule.by_month_day ? { byMonthDay: rule.by_month_day } : {}),
  count: starts.length,
  ...(weekStart ? { firstDayOfWeek: weekStart } : {}),
});

const occurrence = z.object({
  baseEventId: z.string().nullable().optional(),
  start: z.string().nullable().optional(),
} satisfies EventShape);

/** What a caller learns about a series that was just written. */
export const seriesFacts = (starts: string[]) => ({
  dates: starts.length,
  last_date: starts.at(-1)!.slice(0, 10),
});

/** One date that Stalwart cannot expand hides every date, so the last one stands for all. */
export async function findsLastDate(
  jmap: Jmap,
  signal: AbortSignal,
  eventId: string,
  starts: string[],
): Promise<boolean> {
  const last = starts.at(-1)!;
  const near = (days: number) =>
    asDate(Date.parse(`${last}Z`) + days * dayMs).replace(".000Z", "Z");
  const [, get] = await jmap.call(
    ["calendars"],
    [
      [
        "CalendarEvent/query",
        {
          filter: {
            operator: "AND",
            conditions: [{ after: near(-1) }, { before: near(1) }],
          },
          expandRecurrences: true,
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
          properties: Object.keys(occurrence.shape),
        },
      ],
    ],
    signal,
  );
  return expect(getList, get).list.some((event) => {
    const { baseEventId, start } = expect(occurrence, event);
    return baseEventId === eventId && start === last;
  });
}
