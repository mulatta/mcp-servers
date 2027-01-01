import { expect, test } from "vitest";
import { collection, html, json, type Canned } from "../fixtures/instagram.ts";
import { connect, owner } from "../fixtures/mcp.ts";

const recipes = "17000000000000001";
const trips = "17000000000000002";

async function organise() {
  const f = await connect({
    writes: ["collection"],
    timing: { sendMs: 300 },
  });
  f.instagram.collections = [
    [collection(trips, "trips")],
    [collection(recipes, "recipes")],
  ];
  return f;
}

test("create sends the trimmed name once and returns the new ID", async () => {
  const f = await organise();
  expect(
    await f.succeed("instagram_create_collection", { name: "  slow food " }),
  ).toEqual({
    account_id: owner.id,
    collection_id: "17000000000000077",
    name: "slow food",
  });
  expect(f.instagram.writes).toMatchObject([
    {
      doc_id: "27305499509043563",
      variables: { input: { name: "slow food", added_media_ids: [] } },
    },
  ]);
});

test("rename sends the collection and its new name once", async () => {
  const f = await organise();
  const args = { collection_id: recipes, name: "slow food" };
  expect(await f.succeed("instagram_rename_collection", args)).toEqual({
    account_id: owner.id,
    ...args,
  });
  expect(f.instagram.writes).toMatchObject([
    { doc_id: "27163435549949671", variables: { input: args } },
  ]);
});

for (const [tool, doc_id] of [
  ["instagram_add_to_collection", "27261476466806134"],
  ["instagram_remove_from_collection", "27067931769494869"],
] as const)
  test(`${tool} sends one request a post and stops at a failure`, async () => {
    const f = await organise();
    f.instagram.answers.push(undefined, undefined, { status: 429 });
    expect(
      await f.succeed(tool, {
        collection_id: recipes,
        media_ids: ["3", "1", "2", "4"],
      }),
    ).toEqual({
      account_id: owner.id,
      collection_id: recipes,
      items: [
        { media_id: "3", outcome: "done" },
        { media_id: "1", outcome: "done" },
        { media_id: "2", outcome: "refused" },
        { media_id: "4", outcome: "not_sent" },
      ],
      stopped_by: "RATE_LIMITED",
    });
    expect(f.instagram.writes).toMatchObject(
      ["3", "1", "2"].map((media_id) => ({
        doc_id,
        variables: { input: { collection_id: recipes, media_id } },
      })),
    );
  });

for (const [tool, root] of [
  ["instagram_add_to_collection", "xig_media_collection_add_media"],
  ["instagram_remove_from_collection", "xig_media_collection_remove_media"],
] as const)
  test(`${tool} does not take a null collection for a confirmation`, async () => {
    const f = await organise();
    f.instagram.answers.push(json({ data: { [root]: { collection: null } } }));
    expect(
      await f.succeed(tool, { collection_id: recipes, media_ids: ["1"] }),
    ).toMatchObject({
      items: [{ outcome: "unknown" }],
      stopped_by: "UPSTREAM_CHANGED",
    });
  });

test("delete reads the name on any page and then sends the ID once", async () => {
  const f = await organise();
  const args = { collection_id: recipes, name: "recipes" };
  expect(await f.succeed("instagram_delete_collection", args)).toEqual({
    account_id: owner.id,
    ...args,
  });
  expect(f.instagram.writes).toMatchObject([
    {
      doc_id: "27488645427493280",
      variables: { input: { collection_id: recipes } },
    },
  ]);
  expect(f.instagram.dataRequests).toHaveLength(3);
});

for (const [label, args, code] of [
  [
    "another name",
    { collection_id: recipes, name: "trips" },
    "COLLECTION_NAME_MISMATCH",
  ],
  [
    "another letter case",
    { collection_id: recipes, name: "Recipes" },
    "COLLECTION_NAME_MISMATCH",
  ],
  [
    "an ID that is not listed",
    { collection_id: "17000000000000009", name: "recipes" },
    "COLLECTION_UNAVAILABLE",
  ],
] as const)
  test(`delete with ${label} sends nothing`, async () => {
    const f = await organise();
    expect(await f.errorCode("instagram_delete_collection", args)).toBe(code);
    expect(f.instagram.writes).toHaveLength(0);
  });

test("a session lost while delete reads is renewed before the one write", async () => {
  const f = await organise();
  f.instagram.answers.push(html);
  await f.succeed("instagram_delete_collection", {
    collection_id: recipes,
    name: "recipes",
  });
  expect(f.instagram.homeRequests).toHaveLength(2);
  expect(f.instagram.writes).toHaveLength(1);
});

const create = ["instagram_create_collection", { name: "slow food" }] as const;
const rename = [
  "instagram_rename_collection",
  { collection_id: recipes, name: "slow food" },
] as const;
const remove = [
  "instagram_delete_collection",
  { collection_id: recipes, name: "recipes" },
] as const;

for (const [tool, args] of [create, rename, remove])
  for (const [label, answer, code] of [
    ["a 429", { status: 429 }, "RATE_LIMITED"],
    [
      "a challenge",
      { status: 302, location: "/challenge/" },
      "UPSTREAM_BLOCKED",
    ],
    ["HTML with 200", html, "WRITE_OUTCOME_UNKNOWN"],
    ["a server error", { status: 500 }, "WRITE_OUTCOME_UNKNOWN"],
    ["a dropped connection", "drop", "WRITE_OUTCOME_UNKNOWN"],
    ["a hung request", "hang", "WRITE_OUTCOME_UNKNOWN"],
    [
      "GraphQL errors",
      json({ errors: [{ message: "fixture" }] }),
      "WRITE_OUTCOME_UNKNOWN",
    ],
    ["no data", json({ data: null }), "WRITE_OUTCOME_UNKNOWN"],
  ] satisfies [string, Canned | "hang" | "drop", string][])
    test(`${tool}: ${label} is ${code} and is sent once`, async () => {
      const f = await organise();
      const reads = tool === "instagram_delete_collection" ? 2 : 0;
      f.instagram.answers.push(
        ...Array.from({ length: reads }, () => undefined),
        answer,
      );
      expect(await f.errorCode(tool, args)).toBe(code);
      expect(f.instagram.writes).toHaveLength(1);
    });

for (const [label, [tool, args], data] of [
  [
    "a null collection",
    create,
    { xig_media_collection_create: { collection: null } },
  ],
  [
    "an ID that is no collection ID",
    create,
    {
      xig_media_collection_create: {
        collection: { id: "fixture", name: "slow food", media_count: 0 },
      },
    },
  ],
  [
    "a null collection",
    rename,
    { xig_media_collection_edit: { collection: null } },
  ],
  [
    "the old name",
    rename,
    {
      xig_media_collection_edit: {
        collection: { id: recipes, name: "recipes", media_count: 3 },
      },
    },
  ],
] as const)
  test(`${tool}: ${label} does not confirm the write`, async () => {
    const f = await organise();
    f.instagram.answers.push(json({ data }));
    expect(await f.errorCode(tool, args)).toBe("WRITE_OUTCOME_UNKNOWN");
    expect(f.instagram.writes).toHaveLength(1);
  });

for (const did_delete of [false, null])
  test(`did_delete ${did_delete} does not confirm the write`, async () => {
    const f = await organise();
    f.instagram.answers.push(
      undefined,
      undefined,
      json({ data: { xig_media_collection_delete: { did_delete } } }),
    );
    expect(await f.errorCode(...remove)).toBe("WRITE_OUTCOME_UNKNOWN");
  });

test("names and IDs outside the contract never reach Instagram", async () => {
  const f = await organise();
  for (const [tool, args] of [
    ["instagram_create_collection", { name: "   " }],
    ["instagram_create_collection", { name: "x".repeat(101) }],
    ["instagram_rename_collection", { collection_id: recipes, name: "" }],
    [
      "instagram_rename_collection",
      { collection_id: "ALL_MEDIA_AUTO_COLLECTION", name: "x" },
    ],
    ["instagram_delete_collection", { collection_id: recipes }],
    ["instagram_add_to_collection", { media_ids: ["1"] }],
    [
      "instagram_remove_from_collection",
      { collection_id: recipes, media_ids: ["1", "1"] },
    ],
  ] as const)
    expect((await f.call(tool, args)).isError).toBe(true);
  expect(f.instagram.homeRequests).toHaveLength(0);
});

test("collection write logs hold no name or ID", async () => {
  const f = await organise();
  for (const [tool, args] of [create, rename, remove])
    await f.succeed(tool, args);
  await f.succeed("instagram_add_to_collection", {
    collection_id: recipes,
    media_ids: ["3000000000000000001"],
  });
  await f.errorCode("instagram_delete_collection", {
    collection_id: recipes,
    name: "trips",
  });
  const records = await f.diagnostics.finish();
  expect(
    records
      .filter(({ event }) => event === "request.end")
      .map(({ tool, outcome, code }) => [tool, outcome, code]),
  ).toEqual([
    ["instagram_create_collection", "ok", undefined],
    ["instagram_rename_collection", "ok", undefined],
    ["instagram_delete_collection", "ok", undefined],
    ["instagram_add_to_collection", "ok", undefined],
    ["instagram_delete_collection", "error", "COLLECTION_NAME_MISMATCH"],
  ]);
  const log = JSON.stringify(records);
  for (const secret of [
    "slow food",
    "recipes",
    "trips",
    recipes,
    "3000000000000000001",
  ])
    expect(log).not.toContain(secret);
});
