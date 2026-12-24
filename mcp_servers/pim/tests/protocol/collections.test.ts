import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { answer } from "../fixtures/answer.ts";
import { connected, type Connected } from "../fixtures/client.ts";

let env: Connected;
beforeEach(async () => {
  env = await connected({
    tools: [
      "pim_create_calendar",
      "pim_update_calendar",
      "pim_create_address_book",
      "pim_update_address_book",
    ],
  });
});
afterEach(() => env.stop());

const writes = () =>
  env.stalwart.jmapRequests
    .flatMap((request) => request.calls)
    .filter(([name]) => name.endsWith("/set"))
    .map(([name, { accountId: _account, ...args }]) => [name, args]);

describe.each([
  ["calendar", "Calendar"],
  ["address_book", "AddressBook"],
])("%s", (kind, type) => {
  const update = `pim_update_${kind}`;
  const idField = `${kind}_id`;

  test("is created with the name alone", async () => {
    env.stalwart.jmap = answer({
      [`${type}/set`]: { created: { new: { id: "n9" } } },
    });
    const result = await env.call(`pim_create_${kind}`, { name: "Club" });
    expect(result.structured).toEqual({ [idField]: "n9" });
    expect(writes()).toEqual([
      [`${type}/set`, { create: { new: { name: "Club" } } }],
    ]);
  });

  test("gets another name and nothing else", async () => {
    env.stalwart.jmap = answer({
      [`${type}/set`]: { updated: { n1: null } },
    });
    const result = await env.call(update, { [idField]: "n1", name: "Team" });
    expect(result.structured).toEqual({ [idField]: "n1" });
    expect(writes()).toEqual([
      [`${type}/set`, { update: { n1: { name: "Team" } } }],
    ]);
  });

  test("is NOT_FOUND when the account has none with the ID", async () => {
    env.stalwart.jmap = answer({
      [`${type}/set`]: { notUpdated: { n2: { type: "notFound" } } },
    });
    const result = await env.call(update, { [idField]: "n2", name: "Team" });
    expect(result.error?.code).toBe("NOT_FOUND");
  });
});

test("a calendar takes a colour, and null removes it", async () => {
  env.stalwart.jmap = answer({
    "Calendar/set": {
      created: { new: { id: "n9" } },
      updated: { n1: null },
    },
  });
  await env.call("pim_create_calendar", { name: "Club", color: "#3366ff" });
  await env.call("pim_update_calendar", { calendar_id: "n1", color: null });
  expect(writes()).toEqual([
    ["Calendar/set", { create: { new: { name: "Club", color: "#3366ff" } } }],
    ["Calendar/set", { update: { n1: { color: null } } }],
  ]);
});
