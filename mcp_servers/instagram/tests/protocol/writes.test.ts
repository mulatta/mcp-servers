import { expect, test, vi } from "vitest";
import { html, json, post, type Canned } from "../fixtures/instagram.ts";
import { connect, owner } from "../fixtures/mcp.ts";

const save = "27326721586982367";
const unsave = "27203919972607144";

const fail = (message: string, status?: number) =>
  json({ status: "fail", message }, status);
const wait = "Please wait a few minutes before you try again.";

const toolsOf = async ({ client }: Awaited<ReturnType<typeof connect>>) =>
  (await client.listTools()).tools;

test("write tools stay hidden until their group is enabled", async () => {
  const reads = ["instagram_list_collections", "instagram_list_saved"];
  const names = async (f: Awaited<ReturnType<typeof connect>>) =>
    (await toolsOf(f)).map(({ name }) => name).sort();
  const closed = await connect();
  expect(await names(closed)).toEqual(reads);
  const args = { media_ids: ["1"] };
  expect((await closed.call("instagram_save_posts", args)).isError).toBe(true);
  expect(closed.instagram.homeRequests).toHaveLength(0);
  expect(await names(await connect({ writes: ["save"] }))).toEqual([
    ...reads,
    "instagram_save_posts",
    "instagram_unsave_posts",
  ]);
  expect(await names(await connect({ writes: ["collection"] }))).toEqual([
    "instagram_add_to_collection",
    "instagram_create_collection",
    "instagram_delete_collection",
    ...reads,
    "instagram_remove_from_collection",
    "instagram_rename_collection",
  ]);
});

test("annotations tell which writes destroy something", async () => {
  const tools = await toolsOf(
    await connect({ writes: ["save", "collection"] }),
  );
  const destructive = Object.fromEntries(
    tools
      .filter(({ annotations }) => !annotations?.readOnlyHint)
      .map(({ name, annotations }) => [name, annotations?.destructiveHint]),
  );
  expect(destructive).toEqual({
    instagram_save_posts: false,
    instagram_unsave_posts: true,
    instagram_create_collection: false,
    instagram_rename_collection: false,
    instagram_add_to_collection: false,
    instagram_remove_from_collection: true,
    instagram_delete_collection: true,
  });
});

for (const [tool, doc_id] of [
  ["instagram_save_posts", save],
  ["instagram_unsave_posts", unsave],
] as const)
  test(`${tool} sends one request a post in the given order`, async () => {
    const f = await connect({ writes: ["save"] });
    const media_ids = ["3000000000000000003", "1", "2"];
    expect(await f.writePosts(tool, { media_ids })).toEqual({
      account_id: owner.id,
      items: media_ids.map((media_id) => ({ media_id, outcome: "done" })),
      stopped_by: null,
    });
    expect(f.instagram.writes).toMatchObject(
      media_ids.map((media_id) => ({
        doc_id,
        variables: { input: { media_id } },
      })),
    );
    expect(f.instagram.homeRequests).toHaveLength(1);
  });

test("posts outside the contract never reach Instagram", async () => {
  const f = await connect({ writes: ["save"] });
  const eleven = Array.from({ length: 11 }, (_, i) => String(i));
  for (const media_ids of [[], eleven, ["1", "1"], ["1_2"], "1", undefined])
    for (const tool of ["instagram_save_posts", "instagram_unsave_posts"])
      expect((await f.call(tool, { media_ids })).isError).toBe(true);
  expect(f.instagram.homeRequests).toHaveLength(0);
});

const failures: [
  label: string,
  answer: Canned | "hang" | "drop",
  outcome: "refused" | "unknown",
  stopped_by: string,
][] = [
  [
    "a login redirect",
    { status: 302, location: "/accounts/login/" },
    "refused",
    "AUTH_REQUIRED",
  ],
  [
    "a challenge redirect",
    { status: 302, location: "/challenge/" },
    "refused",
    "UPSTREAM_BLOCKED",
  ],
  ["a 400", json({}, 400), "refused", "UPSTREAM_CHANGED"],
  ["a 400 with a list", json([], 400), "refused", "UPSTREAM_CHANGED"],
  ["a 401", { status: 401 }, "refused", "AUTH_REQUIRED"],
  ["a 404 page", { ...html, status: 404 }, "refused", "UPSTREAM_CHANGED"],
  ["a 421", { status: 421 }, "refused", "UPSTREAM_CHANGED"],
  ["a 429", { status: 429 }, "refused", "RATE_LIMITED"],
  ["please wait with 400", fail(wait, 400), "refused", "RATE_LIMITED"],
  [
    "login_required with 200",
    fail("login_required"),
    "refused",
    "AUTH_REQUIRED",
  ],
  [
    "challenge_required with 200",
    fail("challenge_required"),
    "refused",
    "UPSTREAM_BLOCKED",
  ],
  ["please wait with 200", fail(wait), "unknown", "RATE_LIMITED"],
  ["another failure with 200", fail("other"), "unknown", "UPSTREAM_CHANGED"],
  ["HTML with 200", html, "unknown", "AUTH_REQUIRED"],
  ["a server error", { status: 502 }, "unknown", "UPSTREAM_UNAVAILABLE"],
  [
    "a server error that names a login",
    fail("login_required", 500),
    "unknown",
    "UPSTREAM_UNAVAILABLE",
  ],
  ["a dropped connection", "drop", "unknown", "UPSTREAM_UNAVAILABLE"],
  ["a hung request", "hang", "unknown", "TIMEOUT"],
  [
    "GraphQL errors beside a confirmation",
    json({
      data: { xig_media_save: { media: { id: "1" } } },
      errors: [{ message: "fixture" }],
    }),
    "unknown",
    "UPSTREAM_CHANGED",
  ],
  [
    "a null root",
    json({ data: { xig_media_save: null } }),
    "unknown",
    "UPSTREAM_CHANGED",
  ],
  [
    "a null post",
    json({ data: { xig_media_save: { media: null } } }),
    "unknown",
    "UPSTREAM_CHANGED",
  ],
  [
    "a null post ID",
    json({ data: { xig_media_save: { media: { id: null } } } }),
    "unknown",
    "UPSTREAM_CHANGED",
  ],
  [
    "broken JSON",
    { type: "application/json", body: '{"data":' },
    "unknown",
    "UPSTREAM_CHANGED",
  ],
];

for (const [label, answer, outcome, stopped_by] of failures)
  test(`${label} is ${outcome}, is sent once and stops the call`, async () => {
    const f = await connect({ writes: ["save"], timing: { sendMs: 300 } });
    f.instagram.answers.push(undefined, answer);
    const media_ids = ["1", "2", "3", "4"];
    expect(await f.writePosts("instagram_save_posts", { media_ids })).toEqual({
      account_id: owner.id,
      items: [
        { media_id: "1", outcome: "done" },
        { media_id: "2", outcome },
        { media_id: "3", outcome: "not_sent" },
        { media_id: "4", outcome: "not_sent" },
      ],
      stopped_by,
    });
    await f.listSaved();
    expect(
      f.instagram.writes.map(({ variables }) => variables.input.media_id),
    ).toEqual(["1", "2"]);
    expect(f.instagram.homeRequests).toHaveLength(
      stopped_by === "AUTH_REQUIRED" ? 2 : 1,
    );
  });

test("a connection that never opened is refused", async () => {
  const f = await connect({ writes: ["save"] });
  await f.listSaved();
  f.instagram.close();
  await vi.waitFor(() => expect(fetch(f.instagram.url)).rejects.toThrow());
  expect(
    await f.writePosts("instagram_save_posts", { media_ids: ["1", "2"] }),
  ).toMatchObject({
    items: [{ outcome: "refused" }, { outcome: "not_sent" }],
    stopped_by: "UPSTREAM_UNAVAILABLE",
  });
});

test("a write without a session fails before anything is sent", async () => {
  const f = await connect({ writes: ["save"] });
  f.instagram.account = undefined;
  expect(await f.errorCode("instagram_save_posts", { media_ids: ["1"] })).toBe(
    "AUTH_REQUIRED",
  );
  expect(f.instagram.writes).toHaveLength(0);
});

test("parallel calls take turns and keep the spacing", async () => {
  const f = await connect({ writes: ["save"], timing: { spacingMs: 100 } });
  await Promise.all([
    f.writePosts("instagram_save_posts", { media_ids: ["1", "2"] }),
    f.writePosts("instagram_unsave_posts", { media_ids: ["3", "4"] }),
  ]);
  const { writes } = f.instagram;
  expect(writes.map(({ variables }) => variables.input.media_id)).toEqual([
    "1",
    "2",
    "3",
    "4",
  ]);
  for (const [i, { at }] of writes.slice(1).entries())
    expect(at - (writes[i]?.at ?? 0)).toBeGreaterThan(95);
});

test("a failed call does not hold up the next one", async () => {
  const f = await connect({ writes: ["save"] });
  f.instagram.home = html;
  const [failed, next] = await Promise.all([
    f.call("instagram_save_posts", { media_ids: ["1"] }),
    f.call("instagram_save_posts", { media_ids: ["2"] }),
  ]);
  expect([failed.isError, next.isError]).toEqual([true, true]);
  expect(f.instagram.homeRequests).toHaveLength(2);
});

test("no post is sent after the window, and the sent ones are reported", async () => {
  const f = await connect({
    writes: ["save"],
    timing: { spacingMs: 300, windowMs: 500 },
  });
  expect(
    await f.writePosts("instagram_save_posts", { media_ids: ["1", "2", "3"] }),
  ).toMatchObject({
    items: [{ outcome: "done" }, { outcome: "done" }, { outcome: "not_sent" }],
    stopped_by: "TIMEOUT",
  });
  expect(f.instagram.writes).toHaveLength(2);
});

test("waiting for another call counts toward the window", async () => {
  const f = await connect({
    writes: ["save"],
    timing: { sendMs: 400, windowMs: 200 },
  });
  f.instagram.answers.push("hang");
  const [hung, late] = await Promise.all([
    f.writePosts("instagram_save_posts", { media_ids: ["1"] }),
    f.writePosts("instagram_save_posts", { media_ids: ["2"] }),
  ]);
  expect(hung.items).toMatchObject([{ outcome: "unknown" }]);
  expect(late).toMatchObject({
    items: [{ media_id: "2", outcome: "not_sent" }],
    stopped_by: "TIMEOUT",
  });
  expect(f.instagram.writes).toHaveLength(1);
});

test("the read deadline does not hide which posts were done", async () => {
  const f = await connect({
    writes: ["save"],
    timeoutMs: 100,
    timing: { sendMs: 300 },
  });
  f.instagram.answers.push(undefined, "hang");
  expect(
    await f.writePosts("instagram_save_posts", { media_ids: ["1", "2"] }),
  ).toMatchObject({
    items: [{ outcome: "done" }, { outcome: "unknown" }],
    stopped_by: "TIMEOUT",
  });
});

test("a cancelled call sends nothing more", async () => {
  const f = await connect({ writes: ["save"], timing: { spacingMs: 200 } });
  const controller = new AbortController();
  const cancelled = f.client.callTool(
    { name: "instagram_save_posts", arguments: { media_ids: ["1", "2"] } },
    undefined,
    { signal: controller.signal },
  );
  const settled = expect(cancelled).rejects.toThrow();
  await vi.waitFor(() => expect(f.instagram.writes).toHaveLength(1));
  controller.abort();
  await settled;
  await f.writePosts("instagram_save_posts", { media_ids: ["3"] });
  expect(
    f.instagram.writes.map(({ variables }) => variables.input.media_id),
  ).toEqual(["1", "3"]);
});

test("write logs tell what stopped a call and hold no ID", async () => {
  const f = await connect({ writes: ["save"] });
  f.instagram.saved = [[post("3000000000000000001")]];
  f.instagram.answers.push({ status: 429 });
  await f.writePosts("instagram_save_posts", {
    media_ids: ["3000000000000000001", "3000000000000000002"],
  });
  const records = await f.diagnostics.finish();
  expect(records).toContainEqual(
    expect.objectContaining({
      level: "warn",
      event: "request.end",
      tool: "instagram_save_posts",
      outcome: "ok",
      stopped_by: "RATE_LIMITED",
    }),
  );
  expect(records).toContainEqual(
    expect.objectContaining({
      event: "stage.end",
      stage: "upstream.request",
      code: "RATE_LIMITED",
    }),
  );
  const log = JSON.stringify(records);
  for (const secret of [owner.id, owner.token, "300000000000000000"])
    expect(log).not.toContain(secret);
});
