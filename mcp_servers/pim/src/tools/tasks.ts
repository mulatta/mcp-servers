import { z } from "zod";
import type { Jmap } from "../jmap/client.ts";
import { hasParticipants, loadEntry, repeats } from "./calendar-entry.ts";
import { decodeCursor, nextCursor } from "./cursor.ts";
import { tool } from "./define.ts";
import {
  type EventShape,
  iCalendar,
  isDate,
  untranslated,
  untranslatedProperty,
} from "./event-properties.ts";
import { requireShortId } from "./ids.ts";
import {
  endInstant,
  fromFile,
  isTimeZone,
  toInstant,
  timeZone,
  toLocal,
} from "./local-time.ts";
import { zoneNote, zoneRule } from "./person-zone.ts";
import { storedRule } from "./recurrence.ts";
import { alerts, readReminders } from "./reminders.ts";
import { expect, getList, id, queryPage, trueKeys, utcDate } from "./schema.ts";

const progress = [
  "in-process",
  "needs-action",
  "failed",
  "cancelled",
  "completed",
] as const;

const taskSummary = z.object({
  "@type": z.string(),
  id: z.string(),
  calendarIds: z.record(z.string(), z.boolean()).nullable(),
  title: z.string().nullable().optional(),
  start: z.string().nullable().optional(),
  due: z.string().nullable().optional(),
  duration: z.string().nullable().optional(),
  timeZone: z.string().nullable().optional(),
  showWithoutTime: z.boolean().nullable().optional(),
  progress: z.string().nullable().optional(),
  percentComplete: z.number().nullable().optional(),
  priority: z.number().nullable().optional(),
  recurrenceRule: storedRule.nullable().optional(),
  recurrenceOverrides: z
    .record(
      z.string(),
      z.object({ participants: z.unknown().optional(), alerts }),
    )
    .nullable()
    .optional(),
  participants: z.unknown().optional(),
  iCalendar: iCalendar.nullable().optional(),
} satisfies EventShape);
const taskDetail = taskSummary.extend({
  uid: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  alerts,
} satisfies EventShape);
export type Task = z.infer<typeof taskDetail>;

/** Whether the due, or else the start, has no time of day (DUE;VALUE=DATE). */
export function isDateOnly(task: z.infer<typeof taskSummary>): boolean {
  const name =
    task.due || untranslated(task.iCalendar, "due") ? "due" : "start";
  return (
    isDate(task.iCalendar, name) ||
    (task.showWithoutTime === true && !!task[name]?.endsWith("T00:00:00"))
  );
}

export function completedAt(task: z.infer<typeof taskSummary>): string | null {
  const time = fromFile(untranslated(task.iCalendar, "completed"));
  return time?.utc ? `${time.local}Z` : null;
}

export function progressOf(task: z.infer<typeof taskSummary>): string {
  const percent = task.percentComplete ?? 0;
  if (task.progress) return task.progress.toLowerCase();
  if (completedAt(task) || percent >= 100) return "completed";
  return percent > 0 ? "in-process" : "needs-action";
}

const zoned = z.object({ tzid: z.string() });

// Stalwart keeps a time that the clocks skip or repeat only as the file has it.
function momentOf(
  task: z.infer<typeof taskSummary>,
  name: "due" | "start",
): { instant: number; zone: string | null } | null {
  const zone = task.timeZone ?? null;
  const local = task[name];
  if (local) return { instant: toInstant(local, zone), zone };
  const [, parameters, , value] =
    untranslatedProperty(
      task.iCalendar,
      name === "start" ? "dtstart" : "due",
    ) ?? [];
  const time = fromFile(value);
  if (!time) return null;
  const own = time.utc ? "Etc/UTC" : zoned.safeParse(parameters).data?.tzid;
  const read = own ?? zone;
  return { instant: toInstant(time.local, read), zone: read };
}

function dueOf(task: z.infer<typeof taskSummary>) {
  const due = momentOf(task, "due");
  if (due || !task.duration) return due;
  const start = momentOf(task, "start");
  const instant =
    start &&
    endInstant(toLocal(start.instant, start.zone), task.duration, start.zone);
  return start && instant !== null ? { ...start, instant } : null;
}

/** When a task is due for a person in `reader`. */
function dueInstant(task: z.infer<typeof taskSummary>, reader: string) {
  const due = dueOf(task);
  if (!due || due.zone) return due?.instant ?? null;
  return toInstant(toLocal(due.instant, "UTC"), reader);
}

function summarizeTask(task: z.infer<typeof taskSummary>) {
  const due = dueOf(task);
  const start = momentOf(task, "start");
  const zone = task.timeZone ?? due?.zone ?? start?.zone ?? null;
  const dateOnly = isDateOnly(task);
  const shown = (moment: typeof due) =>
    moment && toLocal(moment.instant, zone).slice(0, dateOnly ? 10 : 19);
  return {
    task_id: task.id,
    calendar_ids: trueKeys(task.calendarIds),
    title: task.title ?? null,
    start: shown(start),
    due: shown(due) ?? untranslated(task.iCalendar, "due") ?? null,
    time_zone: zone,
    utc_due:
      due && zone && isTimeZone(zone) && !dateOnly
        ? `${toLocal(due.instant, "UTC")}Z`
        : null,
    progress: progressOf(task),
    percent_complete: task.percentComplete ?? null,
    completed_at: completedAt(task),
    priority: task.priority || null,
    repeats: repeats(task),
    has_participants: hasParticipants(task),
  };
}

const pageSize = 500;
const mostEntries = 5000;
const statePage = queryPage.extend({ queryState: z.string().optional() });

// Stalwart 0.15 has no filter for the type, the due date or the progress.
async function readTasks(
  jmap: Jmap,
  signal: AbortSignal,
  calendarId: string | undefined,
) {
  const tasks = new Map<string, z.infer<typeof taskSummary>>();
  const states = new Set<string | undefined>();
  const most = Math.min(pageSize, await jmap.maxObjectsInGet(signal));
  for (let position = 0; ;) {
    const limit = Math.min(most, mostEntries - position);
    const [query, get] = await jmap.call(
      ["calendars"],
      [
        [
          "CalendarEvent/query",
          {
            ...(calendarId ? { filter: { inCalendar: calendarId } } : {}),
            position,
            limit,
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
            properties: Object.keys(taskSummary.shape),
          },
        ],
      ],
      signal,
    );
    const page = expect(statePage, query);
    states.add(page.queryState);
    for (const found of expect(getList, get).list)
      if (found["@type"] === "Task")
        tasks.set(found.id, expect(taskSummary, found));
    position += page.ids.length;
    const ended = !page.ids.length || position >= (page.total ?? Infinity);
    if (ended || position >= mostEntries)
      return {
        tasks: [...tasks.values()],
        complete: ended && states.size === 1,
      };
  }
}

export const listTasks = tool({
  name: "pim_list_tasks",
  effect: "read",
  description: (settings) =>
    `List tasks (to-dos), sorted by due with undated tasks last, or by progress (in-process, needs-action, failed, cancelled, completed) and then by due. Without progress, every task is listed, also completed ones; open tasks are needs-action and in-process. due_after (inclusive) and due_before (exclusive) are ISO 8601 with an offset and leave undated tasks out. ${zoneNote(settings, " with due_after or due_before")} A due that is a date, or a time without a time zone, counts from midnight or that time there.${settings.timeZone ? "" : " Without it, such a due is sorted as if in UTC."} In the result, due is a date, or a local time in the time_zone beside it. Text that is no date is shown as stored and counts as undated. A task that repeats is listed once, with its first dates. The server reads at most ${mostEntries} calendar entries, events included. complete: false means that there were more, or that the calendar changed meanwhile, so tasks can be missing: give calendar_id, or call again. Read details with pim_get_task.`,
  input: {
    calendar_id: id.optional(),
    progress: z.array(z.enum(progress)).min(1).optional(),
    due_after: utcDate.optional(),
    due_before: utcDate.optional(),
    time_zone: timeZone.optional(),
    sort: z.enum(["due", "progress"]).default("due"),
    limit: z.number().int().min(1).max(100).default(50),
    cursor: z.string().min(1).max(512).optional(),
  },
  check: (input, settings) =>
    (input.due_after || input.due_before) &&
    !(input.time_zone ?? settings.timeZone)
      ? zoneRule
      : undefined,
  async run(given, { jmap, settings, signal }) {
    const input = {
      ...given,
      time_zone: given.time_zone ?? settings.timeZone,
    };
    if (input.calendar_id !== undefined) requireShortId(input.calendar_id);
    const position = decodeCursor("pim_list_tasks", input);
    const { tasks, complete } = await readTasks(
      jmap,
      signal,
      input.calendar_id,
    );
    const from = input.due_after ? Date.parse(input.due_after) : -Infinity;
    const to = input.due_before ? Date.parse(input.due_before) : Infinity;
    const wanted: readonly string[] | undefined = input.progress;
    const rank = (one: string) => (progress as readonly string[]).indexOf(one);
    const matching = tasks
      .map((task) => ({
        task,
        due: dueInstant(task, input.time_zone ?? "Etc/UTC") ?? Infinity,
        progress: progressOf(task),
      }))
      .filter(
        ({ due, progress }) =>
          due >= from &&
          (to === Infinity || due < to) &&
          (from === -Infinity || due !== Infinity) &&
          (!wanted || wanted.includes(progress)),
      )
      .sort(
        (a, b) =>
          (input.sort === "progress"
            ? rank(a.progress) - rank(b.progress)
            : 0) ||
          (a.due === b.due ? 0 : a.due - b.due) ||
          (a.task.id < b.task.id ? -1 : 1),
      );
    const items = matching
      .slice(position, position + input.limit)
      .map(({ task }) => summarizeTask(task));
    return {
      items,
      total: matching.length,
      complete,
      next_cursor: nextCursor(
        "pim_list_tasks",
        input,
        position,
        items.length,
        matching.length,
      ),
    };
  },
});

export const loadTask = (jmap: Jmap, signal: AbortSignal, taskId: string) =>
  loadEntry(jmap, signal, taskId, "Task", z.object({}), taskDetail);

export const getTask = tool({
  name: "pim_get_task",
  effect: "read",
  description:
    "Read one task by ID: the fields of pim_list_tasks plus UID, description, the recurrence rule and the reminders. For a task that repeats, these are the values of the whole series. A reminder has an action (display, email or another one), minutes_before_start, and the stored trigger; the start of a task without one is its due. The mail server sends an email reminder as mail. An event is NOT_FOUND.",
  input: { task_id: id },
  async run(input, { jmap, signal }) {
    const { stored } = await loadTask(jmap, signal, input.task_id);
    return {
      ...summarizeTask(stored),
      uid: stored.uid ?? null,
      description: stored.description ?? null,
      recurrence_rules: stored.recurrenceRule ? [stored.recurrenceRule] : [],
      reminders: readReminders(stored.alerts),
    };
  },
});
