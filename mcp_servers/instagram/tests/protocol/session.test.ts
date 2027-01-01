import { afterEach, expect, test, vi } from "vitest";
import { cookie, userAgent } from "../fixtures/cdp.ts";
import { html, post } from "../fixtures/instagram.ts";
import { connect, cookiesOf, other, owner } from "../fixtures/mcp.ts";

afterEach(() => vi.useRealTimers());

test("the home page is asked for as a document and data as a same-origin request", async () => {
  const f = await connect();
  await f.listSaved();
  await f.listCollections();
  const sent = {
    "user-agent": userAgent,
    cookie:
      "sessionid=fixture-session-secret; ds_user_id=5550001; csrftoken=fixture-csrf-secret",
  };
  expect(f.instagram.homeRequests).toEqual([
    expect.objectContaining({
      ...sent,
      accept: "text/html",
      "sec-fetch-dest": "document",
      "sec-fetch-site": "none",
    }),
  ]);
  const data = {
    ...sent,
    accept: "*/*",
    "accept-language": "en-US,en;q=0.9",
    "x-ig-app-id": "936619743392459",
    "x-csrftoken": owner.csrf,
    referer: "https://www.instagram.com/",
    "sec-fetch-mode": "cors",
    "sec-fetch-dest": "empty",
    "sec-fetch-site": "same-origin",
  };
  expect(f.instagram.dataRequests).toMatchObject([
    { method: "GET", path: "/api/v1/feed/saved/posts/", headers: data },
    {
      method: "POST",
      path: "/api/graphql",
      headers: {
        ...data,
        origin: "https://www.instagram.com",
        "content-type": "application/x-www-form-urlencoded",
      },
    },
  ]);
  expect(Object.keys(f.instagram.dataRequests[1]?.form ?? {}).sort()).toEqual([
    "doc_id",
    "fb_dtsg",
    "variables",
  ]);
});

test("only usable Instagram cookies of the default profile are sent", async () => {
  const f = await connect();
  f.browser.cookies = [
    ...cookiesOf(owner),
    cookie("host", "kept", { domain: "www.instagram.com" }),
    cookie("partition", "kept", {
      partitionKey: {
        topLevelSite: "https://instagram.com",
        hasCrossSiteAncestor: false,
      },
    }),
    cookie("foreign", "leak", { domain: "instagram.com.evil.test" }),
    cookie("help", "leak", { domain: "help.instagram.com" }),
    cookie("path", "leak", { path: "/accounts" }),
    cookie("expired", "leak", { expires: 1 }),
    cookie("opaque", "leak", { partitionKeyOpaque: true }),
    cookie("embedded", "leak", {
      partitionKey: {
        topLevelSite: "https://evil.test",
        hasCrossSiteAncestor: false,
      },
    }),
    cookie("injection", "leak; OTHER=bad"),
    cookie("newline", "leak\r\n"),
  ];
  await f.listSaved();
  expect(f.instagram.dataRequests[0]?.headers.cookie).toBe(
    "sessionid=fixture-session-secret; ds_user_id=5550001; csrftoken=fixture-csrf-secret; host=kept; partition=kept",
  );
  expect(f.browser.cookieQueries).toEqual([
    { target: "default", urls: ["https://www.instagram.com/"] },
  ]);
  expect(f.browser.methods.at(-1)).toBe("Target.detachFromTarget");
});

for (const missing of ["sessionid", "ds_user_id", "csrftoken"])
  test(`a browser without the ${missing} cookie is AUTH_REQUIRED before any request`, async () => {
    const f = await connect();
    f.browser.cookies = cookiesOf(owner).filter(({ name }) => name !== missing);
    expect(await f.errorCode("instagram_list_saved")).toBe("AUTH_REQUIRED");
    expect(f.instagram.homeRequests).toHaveLength(0);
  });

for (const browser of [
  { authority: "evil.test:9222" },
  { redirect: true },
  { noPage: true },
  { closeEarly: true },
  { malformed: true },
])
  test(`a browser with ${JSON.stringify(browser)} is BROWSER_UNAVAILABLE`, async () => {
    const f = await connect({ browser });
    expect(await f.errorCode("instagram_list_saved")).toBe(
      "BROWSER_UNAVAILABLE",
    );
    expect(f.instagram.homeRequests).toHaveLength(0);
  });

test("a signed-out home page is AUTH_REQUIRED and is asked for once", async () => {
  const f = await connect();
  f.instagram.account = undefined;
  expect(await f.errorCode("instagram_list_saved")).toBe("AUTH_REQUIRED");
  expect(f.instagram.homeRequests).toHaveLength(1);
  expect(f.instagram.dataRequests).toHaveLength(0);
});

for (const [label, body] of [
  [
    "another viewer",
    '"appScopedIdentity":"5550002","DTSGInitialData",[],{"token":"t"}',
  ],
  ["no token", '"appScopedIdentity":"5550001"'],
])
  test(`a home page with ${label} is AUTH_REQUIRED`, async () => {
    const f = await connect();
    f.instagram.home = { type: "text/html", body: body ?? "" };
    expect(await f.errorCode("instagram_list_saved")).toBe("AUTH_REQUIRED");
  });

test("a lost session is renewed once and the read succeeds", async () => {
  const f = await connect();
  f.instagram.saved = [[post("1")]];
  await f.listSaved();
  f.instagram.answers.push(html);
  expect((await f.listSaved()).items).toHaveLength(1);
  expect(f.instagram.homeRequests).toHaveLength(2);
  expect(f.instagram.dataRequests).toHaveLength(3);
});

test("concurrent calls share one session", async () => {
  const f = await connect();
  await Promise.all(Array.from({ length: 5 }, () => f.listSaved()));
  expect(f.instagram.homeRequests).toHaveLength(1);
  expect(f.instagram.dataRequests).toHaveLength(5);
});

test("a session lasts five minutes", async () => {
  const f = await connect();
  const start = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  await f.listSaved();
  vi.setSystemTime(start + 299_999);
  await f.listSaved();
  expect(f.instagram.homeRequests).toHaveLength(1);
  vi.setSystemTime(start + 300_000);
  await f.listSaved();
  expect(f.instagram.homeRequests).toHaveLength(2);
});

test("another account in the browser locks the server, even after switching back", async () => {
  const f = await connect();
  await f.listSaved();
  f.signIn(other);
  expect(await f.errorCode("instagram_list_saved")).toBe("ACCOUNT_CHANGED");
  f.signIn(owner);
  expect(await f.errorCode("instagram_list_saved")).toBe("ACCOUNT_CHANGED");
  expect(await f.errorCode("instagram_list_collections")).toBe(
    "ACCOUNT_CHANGED",
  );
});
