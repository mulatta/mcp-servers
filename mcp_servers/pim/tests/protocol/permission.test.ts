import { afterEach, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import { tools } from "../../src/tools/index.ts";

let env: Connected;
afterEach(() => env.stop());

const listed = async () => (await env.client.listTools()).tools;

test("without a setting, exactly the tools that change nothing are listed", async () => {
  env = await connected();
  expect((await listed()).map((tool) => tool.name).sort()).toEqual([
    "pim_get_attachment",
    "pim_get_contact",
    "pim_get_email",
    "pim_get_event",
    "pim_get_sieve_script",
    "pim_get_task",
    "pim_get_thread",
    "pim_get_vacation",
    "pim_list_address_books",
    "pim_list_calendars",
    "pim_list_identities",
    "pim_list_mailboxes",
    "pim_list_sieve_scripts",
    "pim_list_tasks",
    "pim_search_contacts",
    "pim_search_emails",
    "pim_search_events",
    "pim_validate_sieve_script",
  ]);
});

test("a tool that is not named is neither listed nor callable", async () => {
  env = await connected({ tools: ["pim_set_email_flags"] });
  expect((await listed()).map((tool) => tool.name)).toEqual([
    "pim_set_email_flags",
  ]);
  for (const name of ["pim_list_mailboxes", "pim_send_email"])
    expect((await env.client.callTool({ name, arguments: {} })).isError).toBe(
      true,
    );
  expect(env.stalwart.jmapRequests).toHaveLength(0);
});

test("annotations tell reads and permanent deletions apart", async () => {
  env = await connected({ tools: tools.map((tool) => tool.name) });
  const all = await listed();
  expect(
    all
      .filter((tool) => tool.annotations?.destructiveHint)
      .map((tool) => tool.name)
      .sort(),
  ).toEqual([
    "pim_delete_contact",
    "pim_delete_draft",
    "pim_delete_event",
    "pim_delete_mailbox",
    "pim_delete_sieve_script",
    "pim_delete_task",
    "pim_destroy_emails",
  ]);
  const hints = (name: string) =>
    all.find((tool) => tool.name === name)!.annotations;
  expect(hints("pim_get_email")).toMatchObject({
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
  });
  expect(hints("pim_set_email_flags")).toMatchObject({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
  });
  expect(hints("pim_send_email")).toMatchObject({
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
  });
});
