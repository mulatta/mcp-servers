import { expect, test } from "vitest";
import { collection, html, post } from "../fixtures/instagram.ts";
import { connect, owner } from "../fixtures/mcp.ts";

test("debug logs time each step and hold no secret, caption, name, ID or cursor", async () => {
  const f = await connect({ level: "debug" });
  f.instagram.collections = [[collection("17000000000000001", "recipes")]];
  f.instagram.saved = [[post("3000000000000000001")], [post("2")]];
  await f.listCollections();
  const { next_cursor: cursor } = await f.listSaved();
  f.instagram.answers.push(html);
  await f.listSaved({ cursor });
  await f.errorCode("instagram_list_saved", {
    collection_id: "17000000000009",
  });
  const records = await f.diagnostics.finish();

  expect(records.filter(({ event }) => event === "request.end")).toMatchObject([
    {
      level: "info",
      tool: "instagram_list_collections",
      outcome: "ok",
      returned_count: 1,
      auth_cache: "miss",
    },
    { tool: "instagram_list_saved", outcome: "ok", auth_cache: "hit" },
    { tool: "instagram_list_saved", outcome: "ok", auth_cache: "mixed" },
    {
      level: "warn",
      tool: "instagram_list_saved",
      outcome: "error",
      code: "COLLECTION_UNAVAILABLE",
    },
  ]);
  const stages = records.filter(({ event }) => event === "stage.end");
  expect(new Set(stages.map(({ stage }) => stage))).toEqual(
    new Set([
      "auth.wait",
      "auth.refresh",
      "cdp.connect",
      "cdp.cookies",
      "auth.identity",
      "upstream.request",
    ]),
  );

  const log = JSON.stringify(records);
  for (const secret of [
    owner.session,
    owner.csrf,
    owner.token,
    owner.id,
    "sessionid",
    "fixture caption",
    "fixture.author",
    "Fixture Author",
    "FixtureCode",
    "recipes",
    "3000000000000000001",
    "17000000000000001",
    "17000000000009",
    "max-1",
    String(cursor),
    f.browser.url.host,
  ])
    expect(log).not.toContain(secret);
});

test("info logs hold one record a call", async () => {
  const f = await connect({ level: "info" });
  await f.listSaved();
  const records = await f.diagnostics.finish();
  expect(records.map(({ event }) => event)).toEqual(["request.end"]);
});
