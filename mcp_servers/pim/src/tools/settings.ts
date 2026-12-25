import { z } from "zod";
import { SafeError } from "../errors.ts";
import type { Call } from "../jmap/client.ts";
import { tool, type ToolContext } from "./define.ts";
import { requireShortId } from "./ids.ts";
import {
  changesSomething,
  entry,
  expect,
  getList,
  id,
  stateList,
  utcDate,
} from "./schema.ts";
import { created, inReadState, single } from "./set.ts";

const vacation = z.object({
  isEnabled: z.boolean(),
  fromDate: z.string().nullable(),
  toDate: z.string().nullable(),
  subject: z.string().nullable(),
  textBody: z.string().nullable(),
  htmlBody: z.string().nullable(),
});
type Vacation = z.infer<typeof vacation>;

// Stalwart 0.15 has no singleton until the first VacationResponse/set.
const neverSet: Vacation = {
  isEnabled: false,
  fromDate: null,
  toDate: null,
  subject: null,
  textBody: null,
  htmlBody: null,
};

function vacationResult(reply: Vacation) {
  return {
    enabled: reply.isEnabled,
    from_date: reply.fromDate,
    to_date: reply.toDate,
    subject: reply.subject,
    text_body: reply.textBody,
    html_body: reply.htmlBody,
  };
}

async function readVacation({ jmap, signal }: ToolContext) {
  const [result] = await jmap.call(
    ["vacation"],
    [["VacationResponse/get", { ids: ["singleton"] }]],
    signal,
  );
  const answer = expect(stateList, result);
  const found = entry(answer.list, "singleton");
  if (!found && !answer.notFound?.includes("singleton"))
    throw new SafeError("UPSTREAM_CHANGED");
  return {
    state: answer.state,
    reply: found ? expect(vacation, found) : neverSet,
  };
}

export const getVacation = tool({
  name: "pim_get_vacation",
  effect: "read",
  description:
    "Read the vacation (out-of-office) auto-reply: whether it is on, its date range, subject, text and HTML body.",
  input: {},
  run: async (_input, context) =>
    vacationResult((await readVacation(context)).reply),
});

const script = z.object({
  id: z.string(),
  name: z.string().nullable(),
  isActive: z.boolean(),
  blobId: z.string(),
});
const scriptList = z.object({ list: z.array(script) });
type Script = z.infer<typeof script>;

// Stalwart keeps the vacation reply as a script with this name, in any case.
const isReplyName = (name: string | null) => name?.toLowerCase() === "vacation";

const allScripts: Call = ["SieveScript/get", { ids: null }];
const activeScript = (scripts: Script[]) =>
  scripts.find((entry) => entry.isActive);

function ownScript(scripts: Script[], wanted: string): Script {
  const found = scripts.find((entry) => entry.id === wanted);
  if (!found) throw new SafeError("NOT_FOUND");
  if (isReplyName(found.name)) throw new SafeError("VACATION_SCRIPT");
  return found;
}

async function readScripts({ jmap, signal }: ToolContext) {
  const [result] = await jmap.call(["sieve"], [allScripts], signal);
  return expect(scriptList.extend({ state: z.string() }), result);
}

async function readOwnScript({ jmap, signal }: ToolContext, wanted: string) {
  requireShortId(wanted);
  const [result] = await jmap.call(
    ["sieve"],
    [["SieveScript/get", { ids: [wanted] }]],
    signal,
  );
  return ownScript(expect(scriptList, result).list, wanted);
}

export const listSieveScripts = tool({
  name: "pim_list_sieve_scripts",
  effect: "read",
  description:
    "List the account's Sieve filter scripts and which one is active (at most one is). vacation_reply marks the script that belongs to the vacation reply; only pim_set_vacation changes that one.",
  input: {},
  async run(_input, { jmap, signal }) {
    const [result] = await jmap.call(["sieve"], [allScripts], signal);
    return {
      items: expect(scriptList, result).list.map((entry) => ({
        script_id: entry.id,
        name: entry.name,
        active: entry.isActive,
        vacation_reply: isReplyName(entry.name),
      })),
    };
  },
});

const blob = z.object({ id: z.string(), "data:asText": z.string().nullable() });

export const getSieveScript = tool({
  name: "pim_get_sieve_script",
  effect: "read",
  description: "Read one Sieve filter script by ID, including its source text.",
  input: { script_id: id },
  async run(input, { jmap, signal }) {
    requireShortId(input.script_id);
    const [scripts, blobs] = await jmap.call(
      ["sieve", "blob"],
      [
        ["SieveScript/get", { ids: [input.script_id] }],
        [
          "Blob/get",
          {
            "#ids": {
              resultOf: "c0",
              name: "SieveScript/get",
              path: "/list/*/blobId",
            },
            properties: ["data:asText"],
          },
        ],
      ],
      signal,
    );
    const found = entry(expect(getList, scripts).list, input.script_id);
    if (!found) throw new SafeError("NOT_FOUND");
    const parsed = expect(script, found);
    const content = entry(expect(getList, blobs).list, parsed.blobId);
    if (!content) throw new SafeError("UPSTREAM_CHANGED");
    const text = expect(blob, content)["data:asText"];
    // Stalwart answers null when the script is not valid UTF-8.
    if (text === null) throw new SafeError("UPSTREAM_CHANGED");
    return {
      script_id: parsed.id,
      name: parsed.name,
      active: parsed.isActive,
      content: text,
    };
  },
});

const scriptContent = z.string().min(1).max(1_000_000);

/** Uploads Sieve source as blob creation `#script` of the same request. */
const uploadScript = (content: string): [string, Record<string, unknown>] => [
  "Blob/upload",
  {
    create: {
      script: { data: [{ "data:asText": content }], type: "application/sieve" },
    },
  },
];

const uploadResult = z.object({
  created: z
    .record(z.string(), z.object({ id: z.string() }))
    .nullable()
    .optional(),
});

/** The blob ID of upload `#script`, or the server's refusal. */
function uploaded(answer: unknown) {
  const blob = expect(uploadResult, answer).created?.script;
  if (!blob) throw new SafeError("INVALID_REQUEST");
  return blob.id;
}

const validation = z.object({
  error: z
    .object({ type: z.string(), description: z.string().nullable().optional() })
    .nullable(),
});

export const validateSieveScript = tool({
  name: "pim_validate_sieve_script",
  effect: "read",
  description:
    "Check Sieve source with the server's own parser without saving it. Returns valid and the server's error message.",
  input: { content: scriptContent },
  async run(input, { jmap, signal }) {
    // Uploading a blob changes no visible state, so this is not a tracked
    // write. Stalwart 0.15 resolves blob creation IDs in SieveScript/set but
    // not in SieveScript/validate, so the upload is its own request.
    const [upload] = await jmap.call(
      ["blob"],
      [uploadScript(input.content)],
      signal,
    );
    const [result] = await jmap.call(
      ["sieve"],
      [["SieveScript/validate", { blobId: uploaded(upload) }]],
      signal,
    );
    const { error } = expect(validation, result);
    return {
      valid: error === null,
      error: error ? (error.description ?? error.type) : null,
    };
  },
});

const source = z.object({ id: z.string(), "data:asBase64": z.string() });

// Stalwart resolves an included script by name for each mail, also from a global script.
async function refuseIncludes(
  { jmap, signal }: ToolContext,
  scripts: Script[],
) {
  const active = activeScript(scripts);
  if (!active || isReplyName(active.name)) return;
  const [result] = await jmap.call(
    ["blob"],
    [["Blob/get", { ids: [active.blobId], properties: ["data:asBase64"] }]],
    signal,
  );
  const found = entry(expect(getList, result).list, active.blobId);
  const text = Buffer.from(
    expect(source, found)["data:asBase64"],
    "base64",
  ).toString("latin1");
  if (/\binclude\b/i.test(text)) throw new SafeError("SCRIPT_INCLUDES");
}

export const saveSieveScript = tool({
  name: "pim_save_sieve_script",
  effect: "change",
  description:
    "Create a Sieve filter script, or replace the name and source of script_id. The server refuses invalid source with INVALID_REQUEST (check first with pim_validate_sieve_script). Saving never activates a script: incoming mail is filtered as before until pim_activate_sieve_script is called. The active script is not overwritten (SCRIPT_ACTIVE): save under another name without script_id, then activate that script. While the active script contains the word include, even in a comment, nothing is saved (SCRIPT_INCLUDES), because an included script takes effect at once.",
  input: {
    script_id: id.optional(),
    name: z.string().min(1).max(255),
    content: scriptContent,
  },
  run: (input, context) =>
    inReadState(context.attempt, async () => {
      const { jmap, signal, attempt } = context;
      if (isReplyName(input.name)) throw new SafeError("VACATION_SCRIPT");
      const { state, list } = await readScripts(context);
      if (input.script_id && ownScript(list, input.script_id).isActive)
        throw new SafeError("SCRIPT_ACTIVE");
      await refuseIncludes(context, list);
      const fields = { name: input.name, blobId: "#script" };
      const [, result] = await jmap.call(
        ["sieve", "blob"],
        [
          uploadScript(input.content),
          [
            "SieveScript/set",
            {
              ifInState: state,
              ...(input.script_id
                ? { update: { [input.script_id]: fields } }
                : { create: { new: fields } }),
            },
          ],
        ],
        signal,
        { attempt },
      );
      let scriptId = input.script_id;
      if (scriptId) single(result, "updated", scriptId);
      else scriptId = created(result, "new");
      return { script_id: scriptId, name: input.name };
    }),
});

export const activateSieveScript = tool({
  name: "pim_activate_sieve_script",
  effect: "send",
  description:
    "Make script_id the one active Sieve script, or pass null to deactivate filtering. Takes effect for the next incoming mail. The script that was active stops: stopped_script_id names it, or is null, and vacation_reply_stopped says whether it was the vacation reply. The reply's own script is refused (VACATION_SCRIPT); turn the reply on with pim_set_vacation.",
  input: { script_id: id.nullable() },
  idempotent: true,
  async run(input, context) {
    const { jmap, signal, attempt } = context;
    if (input.script_id !== null) await readOwnScript(context, input.script_id);
    const [before, , after] = await jmap.call(
      ["sieve"],
      [
        allScripts,
        [
          "SieveScript/set",
          input.script_id === null
            ? { onSuccessDeactivateScript: true }
            : { onSuccessActivateScript: input.script_id },
        ],
        allScripts,
      ],
      signal,
      { attempt },
    );
    // The set answer does not report activation, so the read in the same
    // request is the confirmation.
    const { list } = expect(scriptList, after);
    if ((activeScript(list)?.id ?? null) !== input.script_id)
      throw new SafeError("WRITE_OUTCOME_UNKNOWN");
    const previous = activeScript(expect(scriptList, before).list);
    const stopped = previous?.id === input.script_id ? undefined : previous;
    return {
      active_script_id: input.script_id,
      stopped_script_id: stopped?.id ?? null,
      vacation_reply_stopped: stopped ? isReplyName(stopped.name) : false,
    };
  },
});

export const deleteSieveScript = tool({
  name: "pim_delete_sieve_script",
  effect: "destroy",
  description:
    "Delete a Sieve script. The active script cannot be deleted (WRITE_REJECTED); deactivate it first with pim_activate_sieve_script. While the active script contains the word include, even in a comment, no other script is deleted (SCRIPT_INCLUDES), because mail is filtered without an included script at once. The vacation reply's script is refused (VACATION_SCRIPT); turn the reply off with pim_set_vacation.",
  input: { script_id: id },
  idempotent: true,
  run: (input, context) =>
    inReadState(context.attempt, async () => {
      const { state, list } = await readScripts(context);
      if (!ownScript(list, input.script_id).isActive)
        await refuseIncludes(context, list);
      const [result] = await context.jmap.call(
        ["sieve"],
        [["SieveScript/set", { ifInState: state, destroy: [input.script_id] }]],
        context.signal,
        { attempt: context.attempt },
      );
      single(result, "destroyed", input.script_id);
      return { deleted: input.script_id };
    }),
});

// Stalwart 0.15 turns the reply off without isEnabled and stops delivery when it is on without a body.
type Bodies =
  | { textBody: string; htmlBody: string | null }
  | { textBody: null; htmlBody: string };
type VacationPatch = Partial<
  Pick<Vacation, "fromDate" | "toDate" | "subject">
> &
  (
    | ({ isEnabled: true } & Bodies)
    | ({ isEnabled: false } & Pick<Vacation, "textBody" | "htmlBody">)
  );

function enabledBodies({
  textBody,
  htmlBody,
}: Pick<Vacation, "textBody" | "htmlBody">): Bodies {
  if (textBody?.trim()) return { textBody, htmlBody };
  if (htmlBody?.trim()) return { textBody: null, htmlBody };
  throw new SafeError("VACATION_TEXT_REQUIRED");
}

const shorterThan = (bytes: number) =>
  z
    .string()
    .max(bytes - 1)
    .refine((value) => Buffer.byteLength(value) < bytes, {
      error: `must be shorter than ${bytes} bytes in UTF-8`,
    });

export const setVacation = tool({
  name: "pim_set_vacation",
  effect: "send",
  description:
    "Turn the vacation auto-reply on or off and change its dates (ISO 8601, null for open-ended), subject (under 512 bytes) and text (under 2048 bytes). Only the given fields change, except that a new text_body removes an HTML body, which html_body_removed reports. The reply cannot be on without a text (VACATION_TEXT_REQUIRED). While on, senders get the reply automatically and the Sieve script that was active stops: stopped_script_id names it, or is null when none stopped. Turning the reply off does not bring that script back; use pim_activate_sieve_script.",
  input: {
    enabled: z.boolean().optional(),
    from_date: utcDate.nullable().optional(),
    to_date: utcDate.nullable().optional(),
    subject: shorterThan(512).nullable().optional(),
    text_body: shorterThan(2048).nullable().optional(),
  },
  check: changesSomething(),
  idempotent: true,
  run: (input, context) =>
    inReadState(context.attempt, async () => {
      const { state, reply } = await readVacation(context);
      const { text_body: textBody = reply.textBody } = input;
      const newText = textBody !== null && textBody !== reply.textBody;
      const bodies = { textBody, htmlBody: newText ? null : reply.htmlBody };
      const patch: VacationPatch = {
        ...((input.enabled ?? reply.isEnabled)
          ? { isEnabled: true, ...enabledBodies(bodies) }
          : { isEnabled: false, ...bodies }),
        ...(input.from_date !== undefined && { fromDate: input.from_date }),
        ...(input.to_date !== undefined && { toDate: input.to_date }),
        ...(input.subject !== undefined && { subject: input.subject }),
      };
      const [before, result, current] = await context.jmap.call(
        ["sieve", "vacation"],
        [
          allScripts,
          [
            "VacationResponse/set",
            { ifInState: state, update: { singleton: patch } },
          ],
          ["VacationResponse/get", { ids: ["singleton"] }],
        ],
        context.signal,
        { attempt: context.attempt },
      );
      single(result, "updated", "singleton");
      const found = entry(expect(getList, current).list, "singleton");
      if (!found) throw new SafeError("WRITE_OUTCOME_UNKNOWN");
      const now = expect(vacation, found);
      if (now.isEnabled !== patch.isEnabled)
        throw new SafeError("WRITE_OUTCOME_UNKNOWN");
      const previous = activeScript(expect(scriptList, before).list);
      return {
        ...vacationResult(now),
        html_body_removed: newText && reply.htmlBody !== null,
        stopped_script_id:
          now.isEnabled && previous && !isReplyName(previous.name)
            ? previous.id
            : null,
      };
    }),
});
