import { expect, test } from "vitest";
import { html, json, post } from "../fixtures/instagram.ts";
import { connect } from "../fixtures/mcp.ts";

const refusals = [
  ["429", { status: 429 }, "RATE_LIMITED"],
  [
    "please wait",
    json(
      {
        status: "fail",
        message: "Please wait a few minutes before you try again.",
      },
      401,
    ),
    "RATE_LIMITED",
  ],
  [
    "challenge_required",
    json({ status: "fail", message: "challenge_required" }, 400),
    "UPSTREAM_BLOCKED",
  ],
  [
    "checkpoint_required",
    json({ status: "fail", message: "checkpoint_required" }, 400),
    "UPSTREAM_BLOCKED",
  ],
  [
    "a redirect to a challenge",
    { status: 302, location: "https://www.instagram.com/challenge/?next=/" },
    "UPSTREAM_BLOCKED",
  ],
  [
    "feedback_required",
    json({ status: "fail", message: "feedback_required" }, 400),
    "UPSTREAM_BLOCKED",
  ],
  [
    "a redirect to a suspended account",
    { status: 302, location: "/accounts/suspended/?next=/" },
    "UPSTREAM_BLOCKED",
  ],
  [
    "a redirect to an identity check",
    { status: 302, location: "/auth_platform/?apc=fixture" },
    "UPSTREAM_BLOCKED",
  ],
  [
    "a redirect to a checkpoint",
    { status: 302, location: "/checkpoint/fixture/" },
    "UPSTREAM_BLOCKED",
  ],
  [
    "GraphQL errors",
    json({ errors: [{ message: "fixture", severity: "CRITICAL" }] }),
    "UPSTREAM_CHANGED",
  ],
  ["an unknown shape", json({ status: "ok" }), "UPSTREAM_CHANGED"],
  ["a 404 page", { ...html, status: 404 }, "UPSTREAM_CHANGED"],
  [
    "broken JSON",
    { type: "application/json", body: '{"items":' },
    "UPSTREAM_CHANGED",
  ],
  ["a server error", { ...html, status: 502 }, "UPSTREAM_UNAVAILABLE"],
  ["a dropped connection", "drop", "UPSTREAM_UNAVAILABLE"],
] as const;

for (const [label, answer, code] of refusals)
  for (const tool of ["instagram_list_saved", "instagram_list_collections"])
    test(`${tool}: ${label} is ${code} and is sent once`, async () => {
      const f = await connect();
      f.instagram.everyAnswer = answer;
      expect(await f.errorCode(tool)).toBe(code);
      expect(f.instagram.dataRequests).toHaveLength(1);
      expect(f.instagram.homeRequests).toHaveLength(1);
    });

for (const [label, answer] of [
  ["HTML", html],
  ["a login redirect", { status: 302, location: "/accounts/login/" }],
  ["login_required", json({ status: "fail", message: "login_required" }, 403)],
] as const)
  test(`${label} twice is AUTH_REQUIRED after one refresh`, async () => {
    const f = await connect();
    f.instagram.everyAnswer = answer;
    expect(await f.errorCode("instagram_list_saved")).toBe("AUTH_REQUIRED");
    expect(f.instagram.dataRequests).toHaveLength(2);
    expect(f.instagram.homeRequests).toHaveLength(2);
  });

test("a collection that stays HTML after a refresh is COLLECTION_UNAVAILABLE", async () => {
  const f = await connect();
  const missing = { collection_id: "17000000000000009" };
  expect(await f.errorCode("instagram_list_saved", missing)).toBe(
    "COLLECTION_UNAVAILABLE",
  );
  expect(f.instagram.dataRequests).toHaveLength(2);
  expect(f.instagram.homeRequests).toHaveLength(2);
  await f.listSaved();
  expect(f.instagram.homeRequests).toHaveLength(2);
});

test("a collection read on a lost login is AUTH_REQUIRED", async () => {
  const f = await connect();
  f.instagram.contents.set("17000000000000001", [[post("1")]]);
  const args = { collection_id: "17000000000000001" };
  await f.listSaved(args);
  f.instagram.account = undefined;
  expect(await f.errorCode("instagram_list_saved", args)).toBe("AUTH_REQUIRED");
});

test("a challenge on the home page is UPSTREAM_BLOCKED", async () => {
  const f = await connect();
  f.instagram.home = { status: 302, location: "/challenge/" };
  expect(await f.errorCode("instagram_list_saved")).toBe("UPSTREAM_BLOCKED");
  expect(f.instagram.homeRequests).toHaveLength(1);
});

test("a page with no readable post is UPSTREAM_CHANGED", async () => {
  const f = await connect();
  f.instagram.saved = [[post("1", { media_type: 99 })], [post("2")]];
  expect(await f.errorCode("instagram_list_saved")).toBe("UPSTREAM_CHANGED");
});

test("a call that outlasts its deadline is TIMEOUT", async () => {
  const f = await connect({ timeoutMs: 300 });
  f.instagram.everyAnswer = "hang";
  expect(await f.errorCode("instagram_list_saved")).toBe("TIMEOUT");
});
