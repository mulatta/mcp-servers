import { expect, test } from "vitest";
import {
  collection,
  collectionsAnswer,
  html,
  json,
} from "../fixtures/instagram.ts";
import { connect, owner } from "../fixtures/mcp.ts";

test("collections carry their ID, name and post count", async () => {
  const f = await connect();
  f.instagram.collections = [
    [
      collection("17000000000000001", "recipes", 4),
      collection("17000000000000002", "trips", 0),
    ],
  ];
  expect(await f.listCollections()).toEqual({
    account_id: owner.id,
    items: [
      { collection_id: "17000000000000001", name: "recipes", post_count: 4 },
      { collection_id: "17000000000000002", name: "trips", post_count: 0 },
    ],
    has_more: false,
  });
});

test("one call follows every page", async () => {
  const f = await connect();
  f.instagram.collections = [
    [collection("1")],
    [collection("2")],
    [collection("3")],
  ];
  const result = await f.listCollections();
  expect(result.items.map((item) => item.collection_id)).toEqual([
    "1",
    "2",
    "3",
  ]);
  expect(result.has_more).toBe(false);
  expect(f.instagram.dataRequests).toHaveLength(3);
});

test("ten pages are the most one call reads, and it says that more remain", async () => {
  const f = await connect();
  const pages = Array.from({ length: 11 }, (_, i) => [
    collection(String(i + 1)),
  ]);
  f.instagram.collections = pages.slice(0, 10);
  expect(await f.listCollections()).toMatchObject({ has_more: false });
  f.instagram.collections = pages;
  f.instagram.dataRequests.length = 0;
  const result = await f.listCollections();
  expect(result.items).toHaveLength(10);
  expect(result.has_more).toBe(true);
  expect(f.instagram.dataRequests).toHaveLength(10);
});

test("a session lost between pages is renewed without repeating collections", async () => {
  const f = await connect();
  f.instagram.collections = [[collection("1")], [collection("2")]];
  f.instagram.answers.push(undefined, html);
  const result = await f.listCollections();
  expect(result.items.map((item) => item.collection_id)).toEqual(["1", "2"]);
  expect(f.instagram.homeRequests).toHaveLength(2);
});

test("a page that comes with errors is UPSTREAM_CHANGED", async () => {
  const f = await connect();
  f.instagram.everyAnswer = json({
    ...collectionsAnswer([[collection("1")]], 0),
    errors: [{ message: "fixture", severity: "CRITICAL" }],
  });
  expect(await f.errorCode("instagram_list_collections")).toBe(
    "UPSTREAM_CHANGED",
  );
});

test("a repeated lost session is AUTH_REQUIRED", async () => {
  const f = await connect();
  f.instagram.everyAnswer = html;
  expect(await f.errorCode("instagram_list_collections")).toBe("AUTH_REQUIRED");
  expect(f.instagram.dataRequests).toHaveLength(2);
});
