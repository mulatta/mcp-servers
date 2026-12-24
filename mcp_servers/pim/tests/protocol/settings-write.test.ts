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
        error: { type: "invalidSieve", description: "line 1: unknown command" },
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

  test("activation is confirmed by reading the scripts back", async () => {
    env = await connected({ tools: ["pim_activate_sieve_script"] });
    env.stalwart.jmap = answer({
      "SieveScript/set": {},
      "SieveScript/get": {
        list: [
          { id: "s1", name: "a", isActive: false, blobId: "b" },
          { id: "s2", name: "b", isActive: true, blobId: "c" },
        ],
      },
    });
    expect(
      (await env.call("pim_activate_sieve_script", { script_id: "s2" }))
        .structured,
    ).toEqual({ active_script_id: "s2" });
    expect(request(0).calls[0]![1]).toMatchObject({
      onSuccessActivateScript: "s2",
    });
    expect(
      (await env.call("pim_activate_sieve_script", { script_id: "s1" })).error
        ?.code,
    ).toBe("WRITE_OUTCOME_UNKNOWN");
    env.stalwart.jmap = answer({
      "SieveScript/set": {},
      "SieveScript/get": {
        list: [{ id: "s1", name: "a", isActive: false, blobId: "b" }],
      },
    });
    expect(
      (await env.call("pim_activate_sieve_script", { script_id: null }))
        .structured,
    ).toEqual({ active_script_id: null });
    expect(request(2).calls[0]![1]).toMatchObject({
      onSuccessDeactivateScript: true,
    });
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
  test("sets the auto-reply and reads it back", async () => {
    env = await connected({ tools: ["pim_set_vacation"] });
    env.stalwart.jmap = answer({
      "VacationResponse/set": { updated: { singleton: null } },
      "VacationResponse/get": {
        list: [
          {
            id: "singleton",
            isEnabled: true,
            fromDate: null,
            toDate: "2026-11-20T00:00:00Z",
            subject: "Away",
            textBody: "Back on the 20th",
          },
        ],
      },
    });
    const result = await env.call("pim_set_vacation", {
      enabled: true,
      to_date: "2026-11-20T09:00:00+09:00",
      subject: "Away",
      text_body: "Back on the 20th",
    });
    expect(result.structured).toEqual({
      enabled: true,
      from_date: null,
      to_date: "2026-11-20T00:00:00Z",
      subject: "Away",
      text_body: "Back on the 20th",
    });
    const [[set, args], [get]] = request(0).calls as [MethodCall, MethodCall];
    expect(set).toBe("VacationResponse/set");
    expect(args.update).toEqual({
      singleton: {
        isEnabled: true,
        toDate: "2026-11-20T00:00:00Z",
        subject: "Away",
        textBody: "Back on the 20th",
      },
    });
    expect(get).toBe("VacationResponse/get");
  });
});
