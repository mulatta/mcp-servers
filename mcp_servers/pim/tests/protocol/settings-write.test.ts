import { afterEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { answer } from "../fixtures/answer.ts";
import { Filters, replyScriptId } from "../fixtures/filters.ts";
import type { MethodCall } from "../fixtures/stalwart.ts";

let env: Connected;
afterEach(() => env.stop());
const request = (index: number) => env.stalwart.jmapRequests[index]!;

const sentMethods = () =>
  env.stalwart.jmapRequests.flatMap(({ calls }) => calls.map(([name]) => name));

const script =
  'require "fileinto";\nif header :contains "subject" "invoice" { fileinto "Bills"; }\n';
const upload = {
  created: { script: { id: "blob1", type: "application/sieve", size: 80 } },
};
const bills = { id: "s9", name: "filters", source: script };

async function account(
  initial: ConstructorParameters<typeof Filters>[0],
  tools: string[],
) {
  env = await connected({ tools });
  const filters = new Filters(structuredClone(initial));
  env.stalwart.jmap = filters.handle;
  return filters;
}

describe("sieve", () => {
  test("validation uploads the text, then asks the server's parser", async () => {
    env = await connected({ tools: ["pim_validate_sieve_script"] });
    env.stalwart.jmap = answer({
      "Blob/upload": upload,
      "SieveScript/validate": { error: null },
    });
    expect(
      (await env.call("pim_validate_sieve_script", { content: script }))
        .structured,
    ).toEqual({
      valid: true,
      error: null,
    });
    // Stalwart 0.15 resolves blob creation IDs in SieveScript/set but not
    // in SieveScript/validate, so the upload is its own request.
    const [[uploadName, uploadArgs]] = request(0).calls as [MethodCall];
    expect(uploadName).toBe("Blob/upload");
    expect(uploadArgs.create).toEqual({
      script: { data: [{ "data:asText": script }], type: "application/sieve" },
    });
    expect(request(0).using).toEqual(
      expect.arrayContaining(["urn:ietf:params:jmap:blob"]),
    );
    const [[validate, validateArgs]] = request(1).calls as [MethodCall];
    expect(validate).toBe("SieveScript/validate");
    expect(validateArgs.blobId).toBe("blob1");
    expect(request(1).using).toContain("urn:ietf:params:jmap:sieve");

    env.stalwart.jmap = answer({
      "Blob/upload": upload,
      "SieveScript/validate": {
        error: {
          type: "invalidScript",
          description: "line 1: unknown command",
        },
      },
    });
    expect(
      (await env.call("pim_validate_sieve_script", { content: "bogus;" }))
        .structured,
    ).toEqual({
      valid: false,
      error: "line 1: unknown command",
    });
  });

  test("saving creates a script and replaces an inactive one", async () => {
    const filters = await account({}, ["pim_save_sieve_script"]);
    const { structured } = await env.call("pim_save_sieve_script", {
      name: "filters",
      content: "keep;\n",
    });
    expect(structured!.name).toBe("filters");
    const { script_id } = structured!;
    expect(filters.source(script_id)).toBe("keep;\n");
    expect(
      (
        await env.call("pim_save_sieve_script", {
          script_id,
          name: "renamed",
          content: script,
        })
      ).structured,
    ).toEqual({ script_id, name: "renamed" });
    expect(filters.scripts).toEqual([
      { id: script_id, name: "renamed", source: script },
    ]);
    expect(filters.active).toBeNull();
  });

  test("the active script is not overwritten", async () => {
    const filters = await account({ scripts: [bills], active: "s9" }, [
      "pim_save_sieve_script",
    ]);
    const { error } = await env.call("pim_save_sieve_script", {
      script_id: "s9",
      name: "filters",
      content: "discard;\n",
    });
    expect(error?.code).toBe("SCRIPT_ACTIVE");
    expect(error?.message).toContain("pim_activate_sieve_script");
    expect(filters.source("s9")).toBe(script);
  });

  test("replacing a script that does not exist sends no write", async () => {
    await account({}, ["pim_save_sieve_script"]);
    expect(
      (
        await env.call("pim_save_sieve_script", {
          script_id: "s9",
          name: "filters",
          content: script,
        })
      ).error?.code,
    ).toBe("NOT_FOUND");
    expect(sentMethods()).toEqual(["SieveScript/get"]);
  });

  test.each([
    'require ["include"];\ninclude :personal "extra";\n',
    'require "include"; INCLUDE\n:once "extra";\n',
    'require ["include"]; if true {include/**/"extra";}\n',
    'require ["include"];\ninclude :global "shared";\n',
  ])("no script changes while the active one has %j", async (source) => {
    const filters = await account(
      {
        scripts: [{ id: "s1", name: "main", source }, bills],
        active: "s1",
      },
      ["pim_save_sieve_script", "pim_delete_sieve_script"],
    );
    for (const target of [{}, { script_id: "s9" }]) {
      const { error } = await env.call("pim_save_sieve_script", {
        ...target,
        name: "extra",
        content: 'redirect "someone@example.org";\n',
      });
      expect(error?.code).toBe("SCRIPT_INCLUDES");
    }
    const { error } = await env.call("pim_delete_sieve_script", {
      script_id: "s9",
    });
    expect(error?.code).toBe("SCRIPT_INCLUDES");
    expect(filters.scripts).toHaveLength(2);
    expect(filters.source("s9")).toBe(script);
  });

  test("a script that is not active may include others", async () => {
    const filters = await account(
      {
        scripts: [
          { id: "s1", name: "main", source: 'include "extra";\n' },
          bills,
        ],
        active: "s9",
      },
      ["pim_save_sieve_script"],
    );
    await env.call("pim_save_sieve_script", {
      name: "extra",
      content: "keep;\n",
    });
    expect(filters.scripts).toHaveLength(3);
  });

  test("the text of the vacation reply is not taken for an include", async () => {
    const filters = await account({ reply: { textBody: "x" } }, [
      "pim_save_sieve_script",
    ]);
    filters.active = replyScriptId;
    filters.scripts[0]!.source = 'vacation "Please include your number";\n';
    const { isError } = await env.call("pim_save_sieve_script", {
      name: "filters",
      content: script,
    });
    expect(isError).toBe(false);
  });

  test.each([
    ["pim_save_sieve_script", { name: "new", content: "keep;\n" }],
    ["pim_delete_sieve_script", { script_id: "s1" }],
  ])(
    "%s checks again when another client changed the scripts",
    async (name, args) => {
      const extra = { id: "s1", name: "extra", source: "keep;\n" };
      const filters = await account({ scripts: [bills, extra], active: "s9" }, [
        name,
      ]);
      filters.interfere = () => {
        filters.interfere = () => {};
        filters.scripts[0]!.source = 'include "extra";\n';
        filters.setReply({ subject: "changes the state" });
      };
      expect((await env.call(name, args)).error?.code).toBe("SCRIPT_INCLUDES");
      expect(filters.scripts.map(({ id }) => id)).toEqual([
        "s9",
        "s1",
        replyScriptId,
      ]);
    },
  );

  test("saving takes no input that activates the script", async () => {
    env = await connected({ tools: ["pim_save_sieve_script"] });
    const result = await env.client.callTool({
      name: "pim_save_sieve_script",
      arguments: { name: "filters", content: script, activate: true },
    });
    expect(result.isError).toBe(true);
    expect(env.stalwart.jmapRequests).toHaveLength(0);
  });

  test("an invalid script is refused without changing anything", async () => {
    env = await connected({ tools: ["pim_save_sieve_script"] });
    env.stalwart.jmap = answer({
      "SieveScript/get": { state: "s1", list: [], notFound: [] },
      "Blob/upload": upload,
      "SieveScript/set": {
        notCreated: { new: { type: "invalidScript", description: "syntax" } },
      },
    });
    expect(
      (
        await env.call("pim_save_sieve_script", {
          name: "x",
          content: "bogus;",
        })
      ).error?.code,
    ).toBe("INVALID_REQUEST");
  });

  test("activation names the script that stopped", async () => {
    const filters = await account(
      {
        scripts: [bills, { id: "s1", name: "other", source: "keep;\n" }],
      },
      ["pim_activate_sieve_script"],
    );
    const activate = async (script_id: string | null) =>
      (await env.call("pim_activate_sieve_script", { script_id })).structured;
    expect(await activate("s9")).toEqual({
      active_script_id: "s9",
      stopped_script_id: null,
      vacation_reply_stopped: false,
    });
    expect(await activate("s9")).toMatchObject({ stopped_script_id: null });
    expect(await activate("s1")).toEqual({
      active_script_id: "s1",
      stopped_script_id: "s9",
      vacation_reply_stopped: false,
    });
    expect(await activate(null)).toEqual({
      active_script_id: null,
      stopped_script_id: "s1",
      vacation_reply_stopped: false,
    });
    expect(filters.active).toBeNull();
  });

  test.each(["s9", null])(
    "activating %s says that the vacation reply stopped",
    async (script_id) => {
      const filters = await account(
        {
          scripts: [bills],
          active: replyScriptId,
          reply: { textBody: "Away" },
        },
        ["pim_activate_sieve_script"],
      );
      expect(
        (await env.call("pim_activate_sieve_script", { script_id })).structured,
      ).toEqual({
        active_script_id: script_id,
        stopped_script_id: replyScriptId,
        vacation_reply_stopped: true,
      });
      expect(filters.active).toBe(script_id);
    },
  );

  test("an activation that the scripts do not show is not confirmed", async () => {
    env = await connected({ tools: ["pim_activate_sieve_script"] });
    env.stalwart.jmap = answer({
      "SieveScript/set": {},
      "SieveScript/get": {
        state: "s1",
        list: [{ id: "s1", name: "a", isActive: false, blobId: "b" }],
        notFound: [],
      },
    });
    expect(
      (await env.call("pim_activate_sieve_script", { script_id: "s1" })).error
        ?.code,
    ).toBe("WRITE_OUTCOME_UNKNOWN");
  });

  test("activating a script that does not exist sends no write", async () => {
    await account({}, ["pim_activate_sieve_script"]);
    expect(
      (await env.call("pim_activate_sieve_script", { script_id: "s9" })).error
        ?.code,
    ).toBe("NOT_FOUND");
    expect(sentMethods()).toEqual(["SieveScript/get"]);
  });

  test.each([
    ["pim_activate_sieve_script", { script_id: replyScriptId }],
    ["pim_delete_sieve_script", { script_id: replyScriptId }],
    [
      "pim_save_sieve_script",
      { script_id: replyScriptId, name: "filters", content: "keep;\n" },
    ],
    ["pim_save_sieve_script", { name: "Vacation", content: "keep;\n" }],
  ])("%s refuses the vacation reply's script", async (name, args) => {
    const filters = await account({ reply: { textBody: "Away" } }, [name]);
    const { error } = await env.call(name, args);
    expect(error?.code).toBe("VACATION_SCRIPT");
    expect(error?.message).toContain("pim_set_vacation");
    expect(filters.active).toBeNull();
    expect(filters.scripts).toEqual([
      { id: replyScriptId, name: "vacation", source: "" },
    ]);
  });

  test("deleting removes a script, but not the active one", async () => {
    const filters = await account(
      {
        scripts: [bills, { id: "s1", name: "other", source: "keep;\n" }],
        active: "s1",
      },
      ["pim_delete_sieve_script"],
    );
    expect(
      (await env.call("pim_delete_sieve_script", { script_id: "s9" }))
        .structured,
    ).toEqual({ deleted: "s9" });
    expect(
      (await env.call("pim_delete_sieve_script", { script_id: "s1" })).error
        ?.code,
    ).toBe("WRITE_REJECTED");
    expect(filters.scripts.map(({ id }) => id)).toEqual(["s1"]);
  });

  test("the active script is refused as active, even when it includes others", async () => {
    await account(
      {
        scripts: [{ id: "s1", name: "main", source: 'include "extra";\n' }],
        active: "s1",
      },
      ["pim_delete_sieve_script"],
    );
    expect(
      (await env.call("pim_delete_sieve_script", { script_id: "s1" })).error
        ?.code,
    ).toBe("WRITE_REJECTED");
  });
});

describe("vacation", () => {
  const set = (args: Record<string, unknown>) =>
    env.call("pim_set_vacation", args);

  test("turns the reply on for an account that never had one", async () => {
    const filters = await account({}, ["pim_set_vacation"]);
    expect(
      (
        await set({
          enabled: true,
          to_date: "2026-11-20T09:00:00+09:00",
          subject: "Away",
          text_body: "Back on the 20th",
        })
      ).structured,
    ).toEqual({
      enabled: true,
      from_date: null,
      to_date: "2026-11-20T00:00:00Z",
      subject: "Away",
      text_body: "Back on the 20th",
      html_body: null,
      html_body_removed: false,
      stopped_script_id: null,
    });
    expect(filters.active).toBe(replyScriptId);
  });

  test.each([
    [undefined, { enabled: true }],
    [undefined, { enabled: true, text_body: " \n" }],
    [{ subject: "Away" }, { enabled: true, subject: "Out" }],
    [{ textBody: "Back soon" }, { enabled: true, text_body: null }],
  ])("reply %j is not turned on by %j", async (reply, args) => {
    const filters = await account(
      { scripts: [bills], active: "s9", ...(reply ? { reply } : {}) },
      ["pim_set_vacation"],
    );
    const { error } = await set(args);
    expect(error?.code).toBe("VACATION_TEXT_REQUIRED");
    expect(error?.message).toContain("text_body");
    expect(filters.active).toBe("s9");
    expect(sentMethods()).not.toContain("VacationResponse/set");
  });

  test("a reply that is on stays on when only its text changes", async () => {
    const filters = await account(
      {
        active: replyScriptId,
        reply: { subject: "Away", textBody: "Back soon" },
      },
      ["pim_set_vacation"],
    );
    expect((await set({ text_body: "Back later" })).structured).toMatchObject({
      enabled: true,
      subject: "Away",
      text_body: "Back later",
      stopped_script_id: null,
    });
    expect((await set({ text_body: null })).error?.code).toBe(
      "VACATION_TEXT_REQUIRED",
    );
    expect(filters.active).toBe(replyScriptId);
    expect(filters.reply!.textBody).toBe("Back later");
  });

  test("names the filter that stopped, and does not bring it back", async () => {
    const filters = await account(
      {
        scripts: [bills],
        active: "s9",
        reply: { textBody: "Back soon" },
      },
      ["pim_set_vacation"],
    );
    expect(
      (await set({ subject: "Away" })).structured!.stopped_script_id,
    ).toBeNull();
    expect(filters.active).toBe("s9");
    expect((await set({ enabled: true })).structured!.stopped_script_id).toBe(
      "s9",
    );
    expect(
      (await set({ enabled: false })).structured!.stopped_script_id,
    ).toBeNull();
    expect(filters.active).toBeNull();
  });

  test("an HTML body counts as text until a new text replaces it", async () => {
    const filters = await account({ reply: { htmlBody: "<p>Away</p>" } }, [
      "pim_set_vacation",
    ]);
    expect((await set({ enabled: true })).structured).toMatchObject({
      enabled: true,
      text_body: null,
      html_body: "<p>Away</p>",
      html_body_removed: false,
    });
    expect((await set({ text_body: "Back soon" })).structured).toMatchObject({
      enabled: true,
      text_body: "Back soon",
      html_body: null,
      html_body_removed: true,
    });
    expect(filters.reply!.htmlBody).toBeNull();
  });

  test("only a new text removes the HTML body of a reply with both", async () => {
    const filters = await account(
      { reply: { textBody: "Away", htmlBody: "<p>Away</p>" } },
      ["pim_set_vacation"],
    );
    for (const args of [
      { subject: "Out" },
      { enabled: true },
      { text_body: "Away" },
      { text_body: null },
    ])
      expect((await set(args)).structured).toMatchObject({
        html_body: "<p>Away</p>",
        html_body_removed: false,
      });
    filters.setReply({ textBody: "Away" });
    expect((await set({ text_body: "Back soon" })).structured).toMatchObject({
      text_body: "Back soon",
      html_body: null,
      html_body_removed: true,
    });
  });

  test("a reply that reads back as off was not confirmed as on", async () => {
    const filters = await account({ reply: { textBody: "Away" } }, [
      "pim_set_vacation",
    ]);
    env.stalwart.jmap = (calls) =>
      calls.flatMap((call) => {
        const answers = filters.handle([call]);
        filters.active = null;
        return answers;
      });
    expect((await set({ enabled: true })).error?.code).toBe(
      "WRITE_OUTCOME_UNKNOWN",
    );
  });

  test("a failed second read does not say that a change was sent", async () => {
    const filters = await account({ reply: { textBody: "Away" } }, [
      "pim_set_vacation",
    ]);
    filters.interfere = () => {
      filters.setReply({ subject: "Changed on the phone" });
      env.stalwart.jmap = () => new Response(null, { status: 503 });
    };
    expect((await set({ enabled: true })).error?.code).toBe(
      "UPSTREAM_UNAVAILABLE",
    );
    expect(filters.active).toBeNull();
  });

  test("reads again when another client changed the reply", async () => {
    const filters = await account(
      { active: replyScriptId, reply: { textBody: "Back soon" } },
      ["pim_set_vacation"],
    );
    filters.interfere = () => {
      filters.interfere = () => {};
      filters.setReply({ textBody: "Changed on the phone" });
    };
    expect((await set({ subject: "Away" })).structured).toMatchObject({
      enabled: true,
      subject: "Away",
      text_body: "Changed on the phone",
    });
  });

  test("gives up when the reply keeps changing", async () => {
    const filters = await account({ reply: { textBody: "Back soon" } }, [
      "pim_set_vacation",
    ]);
    filters.interfere = () => filters.setReply({ textBody: "Changed again" });
    const { error } = await set({ enabled: true });
    expect(error?.code).toBe("STATE_CHANGED");
    expect(error?.message).toContain("Call again");
    expect(filters.active).toBeNull();
    expect(
      sentMethods().filter((name) => name === "VacationResponse/set"),
    ).toHaveLength(2);
  });

  test("refuses a subject and a text that Stalwart has no room for", async () => {
    await account({}, ["pim_set_vacation"]);
    const refusal = async (args: Record<string, unknown>) => {
      const result = await env.client.callTool({
        name: "pim_set_vacation",
        arguments: args,
      });
      return (result.content as { text: string }[])[0]!.text;
    };
    expect(await refusal({ subject: "가".repeat(171) })).toContain("512 bytes");
    expect(await refusal({ text_body: "가".repeat(683) })).toContain(
      "2048 bytes",
    );
    expect(env.stalwart.jmapRequests).toHaveLength(0);
    expect(
      (await set({ subject: "가".repeat(170), text_body: "가".repeat(682) }))
        .isError,
    ).toBe(false);
  });
});

test("a reply that was turned on is not reported as refused", async () => {
  const filters = await account({}, ["pim_set_vacation"]);
  env.stalwart.jmap = (calls) =>
    filters
      .handle(calls)
      .map(([name, args, id]) =>
        name === "SieveScript/get"
          ? ["error", { type: "forbidden" }, id]
          : [name, args, id],
      );
  const { error } = await env.call("pim_set_vacation", {
    enabled: true,
    text_body: "Away",
  });
  expect(error?.code).toBe("WRITE_OUTCOME_UNKNOWN");
});
