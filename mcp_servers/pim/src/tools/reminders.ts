import { z } from "zod";
import type { EventFields } from "./event-properties.ts";
import { toSeconds } from "./local-time.ts";

const asText = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value);

const furthest = 4 * 7 * 24 * 60;
export const reminders = z
  .array(z.number().int().min(0).max(furthest))
  .max(10)
  .refine((all) => new Set(all).size === all.length, "each number once");

export const alerts = z
  .record(z.string(), z.record(z.string(), z.unknown()))
  .nullable()
  .optional();
type Alerts = z.infer<typeof alerts>;
type Alert = NonNullable<Alerts>[string];

const trigger = z.object({
  offset: z.string(),
  relativeTo: z.string().optional(),
});
const leftOver = z.strictObject({
  name: z.unknown().optional(),
  properties: z
    .array(
      z
        .tuple([z.string(), z.record(z.string(), z.unknown()), z.unknown()])
        .rest(z.unknown()),
    )
    .default([]),
  convertedProperties: z.unknown().optional(),
});

// Parts that change neither when nor how a reminder appears.
const harmless: unknown[] = [
  "description",
  "summary",
  "uid",
  "x-wr-alarmuid",
  "x-apple-default-alarm",
  "x-moz-lastack",
];
const translated = ["@type", "action", "trigger", "acknowledged", "iCalendar"];

function minutesBefore(given: unknown): number | null {
  const { data } = trigger.safeParse(given);
  const seconds =
    data && data.relativeTo !== "end" ? toSeconds(data.offset) : null;
  return seconds !== null && seconds <= 0 && seconds % 60 === 0
    ? Math.abs(seconds / 60)
    : null;
}

function read(alert: Alert) {
  const { data } = leftOver.safeParse(alert.iCalendar ?? {});
  const properties = data?.properties ?? [];
  const named = (name: string) => properties.find(([found]) => found === name);
  const [, related, , offset] = named("trigger") ?? [];
  const when =
    alert.trigger ??
    (typeof offset === "string"
      ? {
          "@type": "OffsetTrigger",
          offset,
          ...(String(related?.related).toLowerCase() === "end"
            ? { relativeTo: "end" }
            : {}),
        }
      : null);
  const others = [
    ...properties
      .filter(([name]) => ![...harmless, "action", "trigger"].includes(name))
      .map(([name, , , ...values]) => `${name}: ${values.map(asText).join()}`),
    ...Object.keys(alert).filter((key) => !translated.includes(key)),
    ...(data ? [] : ["iCalendar"]),
  ];
  return {
    // Stalwart 0.15.5 also mails an alarm whose text contains "@email" (groupware/src/calendar/alarm.rs).
    action: JSON.stringify(alert).includes("@email")
      ? "email"
      : String(alert.action ?? named("action")?.[3] ?? "display").toLowerCase(),
    minutes_before_start: minutesBefore(when),
    trigger: when,
    ...(others.length ? { other_properties: others } : {}),
  };
}

export const readReminders = (stored: Alerts) =>
  Object.values(stored ?? {}).map(read);

export const sendsEmail = (stored: Alerts) =>
  readReminders(stored).some(({ action }) => action === "email");

// calcard 0.3.2 drops an offset of zero; as an untranslated property it stays TRIGGER:PT0S.
// RFC 5545 3.6.6 wants a DESCRIPTION, for which an Alert has no name.
const toAlert = (minutes: number) => ({
  "@type": "Alert",
  action: "display",
  ...(minutes
    ? { trigger: { "@type": "OffsetTrigger", offset: `-PT${minutes}M` } }
    : {}),
  iCalendar: {
    name: "valarm",
    properties: [
      ...(minutes ? [] : [["trigger", {}, "duration", "PT0S"]]),
      ["description", {}, "text", "Reminder"],
    ],
  },
});

const newAlerts = (minutes: number[]) =>
  Object.fromEntries(
    minutes.map((each) => [`r-${crypto.randomUUID()}`, toAlert(each)]),
  );

export function replaceReminders(stored: Alerts, wanted: number[]) {
  const entries = Object.entries(stored ?? {}).map(([key, alert]) => {
    const reminder = read(alert);
    const {
      action,
      minutes_before_start: minutes,
      other_properties,
    } = reminder;
    const listable =
      action === "display" &&
      minutes !== null &&
      minutes <= furthest &&
      !other_properties;
    return { key, reminder, minutes: listable ? minutes : null };
  });
  const missing = newAlerts(
    wanted.filter((each) => !entries.some(({ minutes }) => minutes === each)),
  );
  const dropped = entries.filter(
    ({ minutes }) => minutes !== null && !wanted.includes(minutes),
  );
  const pointer = (key: string) =>
    `alerts/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`;
  const patch: EventFields & Record<`alerts/${string}`, unknown> =
    entries.length
      ? Object.fromEntries([
          ...dropped.map(({ key }) => [pointer(key), null]),
          ...Object.entries(missing).map(([key, alert]) => [
            pointer(key),
            alert,
          ]),
        ])
      : { alerts: missing };
  return {
    patch,
    kept: entries
      .filter(({ minutes }) => minutes === null)
      .map(({ reminder }) => reminder),
  };
}

export const createReminders = (wanted: number[]): EventFields =>
  wanted.length ? { alerts: newAlerts(wanted) } : {};
