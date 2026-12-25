import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Jmap } from "../jmap/client.ts";
import type { ToolContext } from "./define.ts";
import {
  type dates,
  type EventFields,
  type EventShape,
  isAllDay,
  isDate,
  untranslated,
} from "./event-properties.ts";
import { findsLastDate, seriesFacts } from "./recurrence.ts";
import { entry, expect, getList } from "./schema.ts";
import { afterWrite, created, single } from "./set.ts";

const named = z.object({
  baseEventId: z.string(),
  recurrenceId: z.string().nullable().optional(),
} satisfies EventShape);

type Stored = z.ZodObject<{ "@type": z.ZodString; id: z.ZodString }>;

// Stalwart refuses writes to the IDs of an expanded query; only baseEventId is writable.
export async function loadEntry<Schema extends Stored>(
  jmap: Jmap,
  signal: AbortSignal,
  entryId: string,
  type: "Event" | "Task",
  detail: z.ZodObject,
  schema: Schema,
) {
  const [byId, base] = await jmap.call(
    ["calendars"],
    [
      [
        "CalendarEvent/get",
        {
          ids: [entryId],
          properties: Object.keys({ ...detail.shape, ...named.shape }),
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
          properties: Object.keys(schema.shape),
        },
      ],
    ],
    signal,
  );
  const found = entry(expect(getList, byId).list, entryId);
  if (!found) throw new SafeError("NOT_FOUND");
  const { baseEventId, recurrenceId } = expect(named, found);
  const behind = entry(expect(getList, base).list, baseEventId);
  if (!behind) throw new SafeError("NOT_FOUND");
  const stored = expect(schema, behind);
  if (stored["@type"] !== type) throw new SafeError("NOT_FOUND");
  return {
    found,
    stored,
    isOccurrence: baseEventId !== entryId && !!recurrenceId,
  };
}

const nobody = z.record(z.string(), z.never()).nullable().optional();
type Version = { participants?: unknown };

export const hasParticipants = ({ participants }: Version) =>
  !nobody.safeParse(participants).success;

type Repeated = {
  recurrenceRule?: unknown;
  recurrenceOverrides?: Record<string, Version> | null | undefined;
};

export const repeats = (entry: Repeated) =>
  !!entry.recurrenceRule ||
  Object.keys(entry.recurrenceOverrides ?? {}).length > 0;

type Entry = Version &
  Repeated &
  z.infer<typeof dates> & { uid?: string | null | undefined };
type Component = "VEVENT" | "VTODO";

// Stalwart 0.15.5 leaves a RECURRENCE-ID without a time out of recurrenceOverrides, so only the calendar file shows a date of an all-day series that was changed alone.
export const beginsWithDate = ({ iCalendar }: Entry) =>
  !!untranslated(iCalendar, "recurrence-id");
const hidesDates = (entry: Entry) =>
  beginsWithDate(entry) ||
  (repeats(entry) && (isAllDay(entry) || isDate(entry.iCalendar, "due")));

/** The files that can hold the entry, because JMAP does not say which calendar file is its own. */
async function readFiles(
  { jmap, signal }: ToolContext,
  component: Component,
  { uid }: Entry,
): Promise<string[]> {
  const texts: string[] = [];
  try {
    if (uid)
      for await (const { text } of findFiles(jmap, signal, component, uid))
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

/** The stored entry, unless a write to it would leave other people behind, and whether only its file shows a changed date. */
export async function writable<Stored extends Entry>(
  context: ToolContext,
  component: Component,
  { stored, isOccurrence }: { stored: Stored; isOccurrence: boolean },
): Promise<{ stored: Stored; hidesChangedDate: boolean }> {
  const versions = [stored, ...Object.values(stored.recurrenceOverrides ?? {})];
  if (versions.some(hasParticipants))
    throw new SafeError("PARTICIPANTS_REFUSED");
  if (isOccurrence) throw new SafeError("OCCURRENCE_REFUSED");
  const files = hidesDates(stored)
    ? await readFiles(context, component, stored)
    : [];
  if (files.some(hasGuests)) throw new SafeError("PARTICIPANTS_REFUSED");
  return { stored, hidesChangedDate: files.some(hasChangedDate) };
}

/** Changes the stored entry, or deletes it when the patch is null. */
export async function writeEntry(
  { jmap, signal, attempt }: ToolContext,
  entryId: string,
  patch: EventFields | null,
) {
  const [result] = await jmap.call(
    ["calendars"],
    [
      [
        "CalendarEvent/set",
        {
          ...(patch
            ? { update: { [entryId]: patch } }
            : { destroy: [entryId] }),
          sendSchedulingMessages: false,
        },
      ],
    ],
    signal,
    { attempt },
  );
  single(result, patch ? "updated" : "destroyed", entryId);
}

export const incompleteFile =
  "incomplete_file: true in the result means that it is stored, but some calendar apps get it empty; do not create it again.";

const xml = { "content-type": "application/xml", depth: "1" };
const calendarsQuery =
  '<d:propfind xmlns:d="DAV:"><d:prop><d:resourcetype/></d:prop></d:propfind>';
const entryQuery = (component: string, uid: string) =>
  `<c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="${component}"><c:prop-filter name="UID"><c:text-match>${inXml(uid)}</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;

const inXml = (text: string) =>
  text.replaceAll("&", "&amp;").replaceAll("<", "&lt;");

const foundPaths = (multistatus: string) =>
  [...multistatus.matchAll(/<D:href>([^<]+)<\/D:href>\s*<D:propstat>/g)].map(
    ([, path]) => path!.replaceAll("&amp;", "&"),
  );

const plainPath = (path: string) => decodeURIComponent(path).replace(/\/$/, "");

const uidOf = (text: string) =>
  /^UID:(.*)$/m
    .exec(text.replaceAll(/\r?\n[ \t]/g, ""))?.[1]
    ?.trimEnd()
    .replaceAll(/\\(.)/g, "$1");

/** The calendar files with this UID. Each calendar can hold one. */
export async function* findFiles(
  jmap: Jmap,
  signal: AbortSignal,
  component: Component,
  uid: string,
) {
  const home = `/dav/cal/${encodeURIComponent(await jmap.username(signal))}/`;
  const calendars = await jmap.dav("PROPFIND", home, signal, {
    headers: xml,
    body: calendarsQuery,
  });
  if (!calendars.ok) throw new SafeError("UPSTREAM_UNAVAILABLE");
  for (const calendar of foundPaths(calendars.text)) {
    if (plainPath(calendar) === plainPath(home)) continue;
    const query = await jmap.dav("REPORT", calendar, signal, {
      headers: xml,
      body: entryQuery(component, uid),
    });
    if (!query.ok) throw new SafeError("UPSTREAM_UNAVAILABLE");
    for (const path of foundPaths(query.text)) {
      const { ok, etag, text } = await jmap.dav("GET", path, signal);
      if (!ok || !etag) throw new SafeError("UPSTREAM_UNAVAILABLE");
      if (uidOf(text) === uid) yield { path, etag, text };
    }
  }
}

// Stalwart 0.15.5 writes no VERSION and PRODID over JMAP, and a CalDAV calendar-query then returns the file empty. 0.16.14 returns it.
async function completeFile(
  jmap: Jmap,
  signal: AbortSignal,
  component: Component,
  uid: string,
): Promise<boolean> {
  const { value: file } = await findFiles(jmap, signal, component, uid).next();
  if (!file) return false;
  if (/^VERSION:/m.test(file.text)) return true;
  const stored = await jmap.dav("PUT", file.path, signal, {
    headers: {
      "content-type": "text/calendar; charset=utf-8",
      "if-match": file.etag,
    },
    body: file.text.replace(
      "BEGIN:VCALENDAR\r\n",
      "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//pim-mcp//EN\r\n",
    ),
  });
  return stored.ok;
}

export async function createEntry(
  context: ToolContext,
  idName: "event_id" | "task_id",
  fields: EventFields,
  starts?: string[],
) {
  const { jmap, signal, attempt } = context;
  const uid = crypto.randomUUID();
  const [result] = await jmap.call(
    ["calendars"],
    [
      [
        "CalendarEvent/set",
        { create: { new: { ...fields, uid } }, sendSchedulingMessages: false },
      ],
    ],
    signal,
    { attempt },
  );
  const entryId = created(result, "new");
  const component = idName === "task_id" ? "VTODO" : "VEVENT";
  return afterWrite(
    context,
    { [idName]: entryId, uid, ...(starts && seriesFacts(starts)) },
    {
      incomplete_file: (bounded) => completeFile(jmap, bounded, component, uid),
      ...(starts && {
        unconfirmed_dates: (bounded) =>
          findsLastDate(jmap, bounded, entryId, starts),
      }),
    },
  );
}
