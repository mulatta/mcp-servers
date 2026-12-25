import { z } from "zod";
import { SafeError } from "../errors.ts";
import {
  createEntry,
  incompleteFile,
  repeats,
  writable,
  writeEntry,
} from "./calendar-entry.ts";
import { type Settings, type ToolContext, tool } from "./define.ts";
import {
  type EventFields,
  untranslated,
  writeAsDates,
} from "./event-properties.ts";
import { requireShortId } from "./ids.ts";
import { happensOnce, timeZone, zoneName } from "./local-time.ts";
import { zoneNote, zoneRule } from "./person-zone.ts";
import { sendsEmail } from "./reminders.ts";
import { changesSomething, id } from "./schema.ts";
import {
  completedAt,
  isDateOnly,
  loadTask,
  progressOf,
  type Task,
} from "./tasks.ts";

const hasTime = (due: string) => due.length > 10;
const toLocal = (due: string) => (hasTime(due) ? due : `${due}T00:00:00`);
const exists = (due: string) => {
  const date = new Date(`${toLocal(due)}Z`);
  return (
    !Number.isNaN(date.valueOf()) && date.toISOString().startsWith(toLocal(due))
  );
};
const dueDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2})?$/, {
    error: "YYYY-MM-DD or YYYY-MM-DDTHH:MM:SS",
    abort: true,
  })
  .refine(exists, "no such date");
const title = z.string().min(1).max(1000);
const text = z.string().max(100_000);
const priority = z.number().int().min(1).max(9);

interface Due {
  due?: string | null | undefined;
  time_zone?: string | undefined;
}

/** The time zone of a new due. A date has none. */
const newZone = ({ due, time_zone }: Due, settings: Settings) =>
  time_zone ?? (due && hasTime(due) ? settings.timeZone : undefined);

function dueProblem(input: Due, settings: Settings): string | undefined {
  const { due, time_zone } = input;
  if (!due || !hasTime(due))
    return time_zone && "Give time_zone only with a time in due";
  const zone = newZone(input, settings);
  if (!zone) return zoneRule;
  return happensOnce(due, zone)
    ? undefined
    : "The clocks of time_zone change so that due comes twice or never, and the mail server would lose it. Give due in UTC, with time_zone Etc/UTC";
}

const dueForms =
  "due is a date (YYYY-MM-DD), or a local time (YYYY-MM-DDTHH:MM:SS) in time_zone. priority is 1 (highest) to 9.";

export const createTask = tool({
  name: "pim_create_task",
  effect: "change",
  description: (settings) =>
    `Create a task (to-do) without participants in a calendar. ${dueForms} ${zoneNote(settings, " with a time")} It gets no reminder. Not idempotent: on WRITE_OUTCOME_UNKNOWN, list the tasks before retrying. ${incompleteFile}`,
  input: {
    calendar_id: id,
    title,
    due: dueDate.optional(),
    time_zone: timeZone.optional(),
    description: text.optional(),
    priority: priority.optional(),
  },
  check: dueProblem,
  async run(input, context) {
    requireShortId(input.calendar_id);
    return createEntry(context, "task_id", {
      "@type": "Task",
      calendarIds: { [input.calendar_id]: true },
      title: input.title,
      progress: "needs-action",
      ...(input.due
        ? {
            due: toLocal(input.due),
            timeZone: newZone(input, context.settings) ?? null,
          }
        : {}),
      ...(input.due && !hasTime(input.due)
        ? writeAsDates({}, "vtodo", ["due"])
        : {}),
      ...(input.description !== undefined
        ? { description: input.description }
        : {}),
      ...(input.priority ? { priority: input.priority } : {}),
    });
  },
});

type Patch = EventFields & Record<`iCalendar/${string}`, unknown>;

/** Replaces the untranslated properties of the names in `replaced`. */
function replaceProperties(
  { iCalendar }: Task,
  replaced: string[],
  added: unknown[][],
): Patch {
  const all = iCalendar?.properties ?? [];
  const kept = all.filter(([name]) => !replaced.includes(name));
  if (kept.length === all.length && !added.length) return {};
  const properties = [...kept, ...added];
  return iCalendar
    ? { "iCalendar/properties": properties }
    : { iCalendar: { name: "vtodo", properties } };
}

// A time stored beside VALUE=DATE loses its hours without an error.
function setDue(task: Task, due: string | null, zone: string | null): Patch {
  const local = due && toLocal(due);
  const names: ("due" | "start")[] = task.start ? ["due", "start"] : ["due"];
  const patch: Patch = { timeZone: zone };
  for (const name of names) patch[name] = local;
  if (task.showWithoutTime) patch.showWithoutTime = null;
  const converted = task.iCalendar?.convertedProperties;
  if (due && !hasTime(due))
    Object.assign(patch, writeAsDates(task, "vtodo", names));
  else
    for (const name of names)
      if (converted?.[name])
        patch[`iCalendar/convertedProperties/${name}`] = null;
  return patch;
}

const zoneOf = (zone: string | null | undefined) =>
  zone ? (zoneName(zone) ?? zone) : null;

function moveDue(task: Task, due: string | null, zone: string | null): Patch {
  // A start at a time that the clocks skip or repeat is only in the file.
  const fixed = task.duration || untranslated(task.iCalendar, "dtstart");
  const shared = !fixed && (!task.start || task.start === task.due);
  if (shared) return setDue(task, due, zone);
  if (due === null && !task.duration) return { due };
  const fits =
    !fixed &&
    due !== null &&
    hasTime(due) !== isDateOnly(task) &&
    zoneOf(zone) === zoneOf(task.timeZone) &&
    toLocal(due) > task.start!;
  if (!fits) throw new SafeError("START_REFUSED");
  return setDue({ ...task, start: null, showWithoutTime: null }, due, zone);
}

const limits =
  "Tasks with participants are refused (PARTICIPANTS_REFUSED), and so is a single occurrence of a task that repeats (OCCURRENCE_REFUSED). A task that repeats by date is also refused when its calendar file cannot be read (EXCEPTIONS_REFUSED), because only the file shows whether one of its dates has participants.";
const series =
  "The due and the progress of a task that repeats stay (REPEATING_TASK_REFUSED).";

const loadWritable = async (
  context: ToolContext,
  taskId: string,
): Promise<Task> => {
  const loaded = await loadTask(context.jmap, context.signal, taskId);
  return (await writable(context, "VTODO", loaded)).stored;
};

function checkProgress(task: Task) {
  if (repeats(task)) throw new SafeError("REPEATING_TASK_REFUSED");
  // Without a start or a due, Stalwart counts reminders from COMPLETED.
  if (!task.start && !task.due && sendsEmail(task.alerts))
    throw new SafeError("EMAIL_REMINDER_REFUSED");
}

// calcard 0.3.2 writes neither of them back at a local time that is not one instant.
const losesTime = ({ start, due, timeZone }: Task) =>
  !!timeZone &&
  [start, due].some((local) => local && !happensOnce(local, timeZone));

export const updateTask = tool({
  name: "pim_update_task",
  effect: "change",
  description: (settings) =>
    `Change fields of a task; only the given fields change, and null clears due, description or priority. calendar_id moves it to another calendar. ${dueForms} ${zoneNote(settings, " with a time")} A start that is equal to the due moves with it; with another start, only a later due in the same form and time zone is taken (START_REFUSED). When the stored due is at a local time that comes twice, a change without a new due is refused (DUE_REFUSED), because the mail server would drop the due. progress is needs-action or in-process and opens a completed task again; pim_complete_task completes one. ${series} A task with a reminder by email keeps its due (EMAIL_REMINDER_REFUSED). ${limits}`,
  input: {
    task_id: id,
    calendar_id: id.optional(),
    title: title.optional(),
    due: dueDate.nullable().optional(),
    time_zone: timeZone.optional(),
    description: text.nullable().optional(),
    priority: priority.nullable().optional(),
    progress: z.enum(["needs-action", "in-process"]).optional(),
  },
  check: (input, settings) =>
    dueProblem(input, settings) ?? changesSomething("task_id")(input),
  idempotent: true,
  inTurn: true,
  async run(input, context) {
    if (input.calendar_id !== undefined) requireShortId(input.calendar_id);
    const task = await loadWritable(context, input.task_id);
    if (input.due === undefined && losesTime(task))
      throw new SafeError("DUE_REFUSED");
    const patch: Patch = {};
    const replaced: string[] = [];
    if (input.calendar_id !== undefined)
      patch.calendarIds = { [input.calendar_id]: true };
    if (input.title !== undefined) patch.title = input.title;
    if (input.description !== undefined) patch.description = input.description;
    if (input.priority !== undefined) patch.priority = input.priority;
    if (input.due !== undefined) {
      if (repeats(task)) throw new SafeError("REPEATING_TASK_REFUSED");
      if (sendsEmail(task.alerts))
        throw new SafeError("EMAIL_REMINDER_REFUSED");
      Object.assign(
        patch,
        moveDue(task, input.due, newZone(input, context.settings) ?? null),
      );
      replaced.push("due");
    }
    if (input.progress !== undefined) {
      checkProgress(task);
      patch.progress = input.progress;
      if (task.percentComplete === 100) patch.percentComplete = null;
      replaced.push("completed");
    }
    Object.assign(patch, replaceProperties(task, replaced, []));
    await writeEntry(context, task.id, patch);
    return { task_id: input.task_id };
  },
});

export const completeTask = tool({
  name: "pim_complete_task",
  effect: "change",
  description: `Mark a task as completed now. A task that is completed already stays as it is. pim_update_task opens it again with progress. A due at a local time that comes twice is refused (DUE_REFUSED) until pim_update_task sets another. ${series} ${limits}`,
  input: { task_id: id },
  idempotent: true,
  inTurn: true,
  async run(input, context) {
    const task = await loadWritable(context, input.task_id);
    if (progressOf(task) === "completed")
      return { task_id: input.task_id, completed_at: completedAt(task) };
    if (losesTime(task)) throw new SafeError("DUE_REFUSED");
    checkProgress(task);
    const now = `${new Date().toISOString().slice(0, 19)}Z`;
    await writeEntry(context, task.id, {
      progress: "completed",
      percentComplete: 100,
      ...replaceProperties(
        task,
        ["completed"],
        [["completed", {}, "date-time", now.replaceAll(/[-:]/g, "")]],
      ),
    });
    return { task_id: input.task_id, completed_at: now };
  },
});

export const deleteTask = tool({
  name: "pim_delete_task",
  effect: "destroy",
  description: `Delete a task for good, including every date if it repeats. ${limits}`,
  input: { task_id: id },
  idempotent: true,
  async run(input, context) {
    const task = await loadWritable(context, input.task_id);
    await writeEntry(context, task.id, null);
    return { deleted: input.task_id };
  },
});
