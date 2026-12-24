import { z } from "zod";

// Names from calcard 0.3.2 src/jscalendar/types.rs; Stalwart 0.15.5 silently drops any other.
export type EventProperty =
  | "@type"
  | "acknowledged"
  | "action"
  | "alerts"
  | "baseEventId"
  | "byDay"
  | "byHour"
  | "byMinute"
  | "byMonth"
  | "byMonthDay"
  | "bySecond"
  | "bySetPosition"
  | "byWeekNo"
  | "byYearDay"
  | "calendarAddress"
  | "calendarIds"
  | "categories"
  | "color"
  | "contentType"
  | "coordinates"
  | "count"
  | "created"
  | "day"
  | "delegatedFrom"
  | "delegatedTo"
  | "description"
  | "descriptionContentType"
  | "display"
  | "due"
  | "duration"
  | "email"
  | "entries"
  | "estimatedDuration"
  | "excluded"
  | "expectReply"
  | "features"
  | "firstDayOfWeek"
  | "freeBusyStatus"
  | "frequency"
  | "hideAttendees"
  | "href"
  | "id"
  | "interval"
  | "invitedBy"
  | "isDraft"
  | "isOrigin"
  | "keywords"
  | "kind"
  | "links"
  | "locale"
  | "locations"
  | "locationTypes"
  | "mayInviteOthers"
  | "mayInviteSelf"
  | "memberOf"
  | "method"
  | "name"
  | "nthOfPeriod"
  | "offset"
  | "participants"
  | "participationComment"
  | "participationStatus"
  | "percentComplete"
  | "priority"
  | "privacy"
  | "prodId"
  | "progress"
  | "recurrenceId"
  | "recurrenceIdTimeZone"
  | "recurrenceOverrides"
  | "rel"
  | "relatedTo"
  | "relation"
  | "relativeTo"
  | "replyTo"
  | "requestStatus"
  | "roles"
  | "rscale"
  | "sentBy"
  | "scheduleAgent"
  | "scheduleForceSend"
  | "scheduleSequence"
  | "scheduleStatus"
  | "scheduleUpdated"
  | "sendTo"
  | "sequence"
  | "showWithoutTime"
  | "size"
  | "skip"
  | "source"
  | "start"
  | "status"
  | "timeZone"
  | "title"
  | "trigger"
  | "uid"
  | "until"
  | "updated"
  | "uri"
  | "useDefaultAlerts"
  | "utcEnd"
  | "utcStart"
  | "virtualLocations"
  | "when"
  | "endTimeZone"
  | "mainLocationId"
  | "organizerCalendarAddress"
  | "recurrenceRule"
  | "properties"
  | "components"
  | "valueType"
  | "convertedProperties"
  | "parameters"
  | "iCalendar"
  | "blobId";

export type EventShape = Partial<Record<EventProperty, z.ZodType>>;
export type EventFields = Partial<Record<EventProperty, unknown>>;

/** What Stalwart keeps of an iCalendar component that JSCalendar has no name for. */
export const iCalendar = z.looseObject({
  properties: z
    .array(z.tuple([z.string(), z.unknown(), z.unknown()]).rest(z.unknown()))
    .optional(),
  convertedProperties: z.record(z.string(), z.unknown()).optional(),
} satisfies EventShape);

const dateParameter = z.object({
  parameters: z.object({ value: z.literal("DATE") }),
});
/** Whether the calendar file has a date without a time here (VALUE=DATE). */
export const isDate = (component: unknown, name: string) =>
  dateParameter.safeParse(
    iCalendar.safeParse(component).data?.convertedProperties?.[name],
  ).success;

const endName = z.object({ name: z.literal("dtend") });
/** Whether the duration stands for an end that the calendar file names (DTEND). */
export const isEndInFile = (component: unknown) =>
  endName.safeParse(
    iCalendar.safeParse(component).data?.convertedProperties?.duration,
  ).success;

/** What of a stored entry says that it is all-day, or has no time zone. */
export const dates = z.object({
  timeZone: z.string().nullable().optional(),
  showWithoutTime: z.boolean().nullable().optional(),
  iCalendar: iCalendar.nullable().optional(),
} satisfies EventShape);

// After a change over JMAP, Stalwart 0.15.5 says it only as VALUE=DATE.
export const isAllDay = (stored: z.infer<typeof dates>) =>
  stored.showWithoutTime === true || isDate(stored.iCalendar, "start");

const asDate = { parameters: { value: "DATE" } };

/** The patch that makes the calendar file show the named times as dates. */
export function writeAsDates(
  { iCalendar }: { iCalendar?: z.infer<typeof dates>["iCalendar"] },
  kind: "vevent" | "vtodo",
  names: ("start" | "due")[],
): Record<string, unknown> {
  const convertedProperties = Object.fromEntries(
    names.map((name) => [name, asDate]),
  );
  if (!iCalendar) return { iCalendar: { name: kind, convertedProperties } };
  if (!iCalendar.convertedProperties)
    return { "iCalendar/convertedProperties": convertedProperties };
  return Object.fromEntries(
    names.map((name) => [`iCalendar/convertedProperties/${name}`, asDate]),
  );
}

export const untranslatedProperty = (component: unknown, name: string) =>
  iCalendar
    .safeParse(component)
    .data?.properties?.find(([found]) => found === name);

export const untranslated = (component: unknown, name: string) =>
  untranslatedProperty(component, name)?.[3];
