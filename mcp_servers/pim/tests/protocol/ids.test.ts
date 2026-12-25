import { afterEach, beforeEach, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import type { JmapHandler } from "../fixtures/stalwart.ts";
import { tools } from "../../src/tools/index.ts";

// Stalwart finds an object by the lower 32 bits and answers with the ID it was given.
const lenient: JmapHandler = (calls) =>
  calls.map(([name, args, id]) => {
    const given = (args.ids ?? (args["#ids"] ? ["n1"] : [])) as string[];
    const answer = {
      list: given.map((one) => ({
        id: one,
        "@type": "Event",
        baseEventId: "n1",
        calendarIds: { n1: true },
        addressBookIds: { b1: true },
        uid: "u1",
        kind: "group",
        members: { u1: true },
        name: name.startsWith("Sieve") ? "x" : { full: "x" },
        isActive: true,
        blobId: "x1",
      })),
      ids: [],
      position: 0,
      total: 0,
      queryState: "s1",
      created: { new: { id: "n9" } },
      updated: args.update,
      destroyed: args.destroy,
    };
    return [name, answer, id];
  });

let env: Connected;
beforeEach(async () => {
  env = await connected({ tools: tools.map((tool) => tool.name) });
  env.stalwart.jmap = lenient;
});
afterEach(() => env.stop());

const occurrence = "eaaaaab";
const event = {
  title: "x",
  start: "2026-11-20T09:00:00",
  time_zone: "Asia/Seoul",
  duration: "PT1H",
};
const range = {
  after: "2026-01-01T00:00:00Z",
  before: "2026-02-01T00:00:00Z",
  time_zone: "Asia/Seoul",
};

const methods = () =>
  env.stalwart.jmapRequests
    .flatMap(({ calls }) => calls)
    .map(([method]) => method);

test.each<[string, Record<string, unknown>]>([
  ["pim_search_events", { ...range, calendar_id: occurrence }],
  ["pim_create_event", { ...event, calendar_id: occurrence }],
  ["pim_update_event", { event_id: "n1", calendar_id: occurrence }],
  ["pim_list_tasks", { calendar_id: occurrence }],
  ["pim_create_task", { calendar_id: occurrence, title: "x" }],
  ["pim_update_calendar", { calendar_id: occurrence, name: "x" }],
  ["pim_update_address_book", { address_book_id: occurrence, name: "x" }],
  ["pim_search_contacts", { address_book_id: occurrence }],
  ["pim_create_contact", { address_book_id: occurrence, name: "x" }],
  ["pim_get_contact", { contact_id: occurrence }],
  ["pim_update_contact", { contact_id: occurrence, notes: [{ value: "x" }] }],
  ["pim_delete_contact", { contact_id: occurrence }],
  [
    "pim_move_contact",
    {
      contact_id: occurrence,
      from_address_book_id: "b1",
      to_address_book_id: "b2",
    },
  ],
  [
    "pim_move_contact",
    {
      contact_id: "c1",
      from_address_book_id: "b1",
      to_address_book_id: occurrence,
    },
  ],
  ["pim_create_contact_group", { address_book_id: occurrence, name: "x" }],
  [
    "pim_create_contact_group",
    { address_book_id: "b1", name: "x", contact_ids: ["c1", occurrence] },
  ],
  ["pim_add_contacts_to_group", { group_id: occurrence, contact_ids: ["c1"] }],
  [
    "pim_add_contacts_to_group",
    { group_id: "c2", contact_ids: ["c1", occurrence] },
  ],
  [
    "pim_remove_contacts_from_group",
    { group_id: occurrence, member_uids: ["u1"] },
  ],
  ["pim_get_sieve_script", { script_id: occurrence }],
  ["pim_activate_sieve_script", { script_id: occurrence }],
])("%s takes no ID of an occurrence in %j", async (name, args) => {
  expect((await env.call(name, args)).error?.code).toBe("NOT_FOUND");
  expect(methods().filter((method) => method.endsWith("/set"))).toEqual([]);
});

test("event tools take the ID of an occurrence", async () => {
  const args = { event_id: occurrence };
  expect((await env.call("pim_get_event", args)).structured?.event_id).toBe(
    occurrence,
  );
  expect((await env.call("pim_delete_event", args)).structured).toEqual({
    deleted: occurrence,
  });
});
