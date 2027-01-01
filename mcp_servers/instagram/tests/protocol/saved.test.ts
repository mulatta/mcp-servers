import { expect, test } from "vitest";
import { post } from "../fixtures/instagram.ts";
import { connect, owner } from "../fixtures/mcp.ts";

test("a saved post carries the fields an agent sorts by", async () => {
  const f = await connect();
  f.instagram.saved = [
    [
      post("3000000000000000001", {
        code: "AbC-1_x",
        taken_at: 1_700_000_000,
        caption: { text: "slow cooker stew" },
        user: { username: "cook.fixture", full_name: "Cook Fixture" },
        saved_collection_ids: ["17000000000000001", "17000000000000002"],
      }),
    ],
  ];
  expect(await f.listSaved()).toEqual({
    account_id: owner.id,
    items: [
      {
        media_id: "3000000000000000001",
        url: "https://www.instagram.com/p/AbC-1_x/",
        username: "cook.fixture",
        full_name: "Cook Fixture",
        caption: "slow cooker stew",
        type: "photo",
        posted_at: "2023-11-14T22:13:20.000Z",
        collection_ids: ["17000000000000001", "17000000000000002"],
      },
    ],
    unreadable_count: 0,
    next_cursor: null,
    has_more: false,
  });
});

for (const [label, change] of [
  ["an unknown kind", { media_type: 99 }],
  ["no author", { user: undefined }],
  ["an impossible time", { taken_at: 1e15 }],
] as const)
  test(`a post with ${label} is counted and the rest is read`, async () => {
    const f = await connect();
    f.instagram.saved = [
      [post("1"), post("2", change), post("3")],
      [post("4")],
    ];
    const first = await f.listSaved();
    expect(first.items.map((item) => item.media_id)).toEqual(["1", "3"]);
    expect(first.unreadable_count).toBe(1);
    const second = await f.listSaved({ cursor: first.next_cursor });
    expect(second.items.map((item) => item.media_id)).toEqual(["4"]);
    expect(second.unreadable_count).toBe(0);
  });

test("unreadable posts are counted among the uncategorized too", async () => {
  const f = await connect();
  f.instagram.saved = [
    [
      post("1", { saved_collection_ids: ["17000000000000001"] }),
      post("2", { media_type: 99 }),
    ],
  ];
  expect(await f.listSaved({ uncategorized: true })).toMatchObject({
    items: [],
    unreadable_count: 1,
  });
});

test("post kinds are told apart and a missing caption is null", async () => {
  const f = await connect();
  f.instagram.saved = [
    [
      post("1", { media_type: 2, product_type: "clips", caption: null }),
      post("2", { media_type: 2 }),
      post("3", { media_type: 8, product_type: "carousel_container" }),
    ],
  ];
  const { items } = await f.listSaved();
  expect(
    items.map(({ type, url, caption }) => ({ type, url, caption })),
  ).toEqual([
    {
      type: "reel",
      url: "https://www.instagram.com/reel/FixtureCode/",
      caption: null,
    },
    {
      type: "video",
      url: "https://www.instagram.com/p/FixtureCode/",
      caption: "fixture caption",
    },
    {
      type: "carousel",
      url: "https://www.instagram.com/p/FixtureCode/",
      caption: "fixture caption",
    },
  ]);
});

test("a 19-digit post ID survives even when pk differs", async () => {
  const f = await connect();
  f.instagram.saved = [
    [post("3000000000000000001", {}, "3000000000000000999")],
  ];
  const { items } = await f.listSaved();
  expect(items.map((item) => item.media_id)).toEqual(["3000000000000000001"]);
});

test("next_cursor walks every page, one request a call", async () => {
  const f = await connect();
  f.instagram.saved = [[post("1"), post("2")], [post("3")], [post("4")]];
  const seen: string[] = [];
  let cursor: string | null | undefined;
  let calls = 0;
  while (cursor !== null) {
    const page = await f.listSaved(cursor ? { cursor } : {});
    seen.push(...page.items.map((item) => item.media_id));
    cursor = page.next_cursor;
    calls++;
  }
  expect(seen).toEqual(["1", "2", "3", "4"]);
  expect(calls).toBe(3);
  expect(f.instagram.dataRequests).toHaveLength(3);
  expect(f.instagram.homeRequests).toHaveLength(1);
});

test("a collection is read by its ID, page by page", async () => {
  const f = await connect();
  f.instagram.saved = [[post("9")]];
  f.instagram.contents.set("17000000000000001", [[post("1")], [post("2")]]);
  const collection_id = "17000000000000001";
  const first = await f.listSaved({ collection_id });
  const second = await f.listSaved({
    collection_id,
    cursor: first.next_cursor,
  });
  expect(first.items.map((item) => item.media_id)).toEqual(["1"]);
  expect(second.items.map((item) => item.media_id)).toEqual(["2"]);
  expect(second.has_more).toBe(false);
});

test("uncategorized keeps posts in no collection and may return an empty page", async () => {
  const f = await connect();
  const sorted = { saved_collection_ids: ["17000000000000001"] };
  f.instagram.saved = [[post("1", sorted)], [post("2"), post("3", sorted)]];
  const first = await f.listSaved({ uncategorized: true });
  expect(first).toMatchObject({ items: [], has_more: true });
  expect(f.instagram.dataRequests).toHaveLength(1);
  const second = await f.listSaved({
    uncategorized: true,
    cursor: first.next_cursor,
  });
  expect(second.items.map((item) => item.media_id)).toEqual(["2"]);
  expect(second.has_more).toBe(false);
});

test("a cursor works on a server that did not issue it", async () => {
  const issuer = await connect();
  const reader = await connect();
  for (const f of [issuer, reader])
    f.instagram.saved = [[post("1")], [post("2")]];
  const { next_cursor: cursor } = await issuer.listSaved();
  const { items } = await reader.listSaved({ cursor });
  expect(items.map((item) => item.media_id)).toEqual(["2"]);
});

test("a cursor from another scope or a malformed one is refused without a request", async () => {
  const f = await connect();
  f.instagram.saved = [[post("1")], [post("2")]];
  f.instagram.contents.set("17000000000000001", [[post("1")], [post("2")]]);
  const { next_cursor: all } = await f.listSaved();
  const { next_cursor: one } = await f.listSaved({
    collection_id: "17000000000000001",
  });
  const sent = f.instagram.dataRequests.length;
  for (const args of [
    { cursor: all, uncategorized: true },
    { cursor: all, collection_id: "17000000000000001" },
    { cursor: one, collection_id: "17000000000000002" },
    { cursor: one },
    { cursor: "not a cursor" },
    { cursor: Buffer.from("{}").toString("base64url") },
    { cursor: "" },
  ])
    expect(await f.errorCode("instagram_list_saved", args)).toBe(
      "CURSOR_INVALID",
    );
  expect(f.instagram.dataRequests).toHaveLength(sent);
});

test("arguments outside the contract never reach Instagram", async () => {
  const f = await connect();
  for (const args of [
    { collection_id: "17000000000000001", uncategorized: true },
    { uncategorized: false },
    { collection_id: "ALL_MEDIA_AUTO_COLLECTION" },
    { collection_id: "1/../../saved" },
    { limit: 5 },
  ])
    expect((await f.call("instagram_list_saved", args)).isError).toBe(true);
  expect(f.instagram.homeRequests).toHaveLength(0);
  expect(f.instagram.dataRequests).toHaveLength(0);
});
