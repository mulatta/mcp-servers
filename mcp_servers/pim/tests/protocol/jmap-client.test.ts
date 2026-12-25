import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { SafeError } from "../../src/errors.ts";
import { Jmap, using, type Attempt } from "../../src/jmap/client.ts";
import { accountId, session, username } from "../fixtures/stalwart.ts";
import { signedIn, type SignedIn } from "../fixtures/setup.ts";
import { captureLogs } from "../fixtures/log.ts";

let env: SignedIn;
beforeEach(async () => {
  env = await signedIn();
});
afterEach(() => env.stop());

const signal = () => new AbortController().signal;
const codeOf = async (promise: Promise<unknown>) =>
  promise.then(
    () => "none",
    (error) => (error instanceof SafeError ? error.code : String(error)),
  );
const fresh = (): Attempt => ({ dispatched: false });

test("calls carry the account, capabilities and password; the session is fetched once", async () => {
  env.stalwart.jmap = (calls) =>
    calls.map(([name, , id]) => [name, { list: [], seen: name }, id]);
  const first = await env.jmap.call(
    ["mail"],
    [["Mailbox/get", { ids: null }]],
    signal(),
  );
  expect(first).toEqual([{ list: [], seen: "Mailbox/get" }]);
  await env.jmap.call(["mail"], [["Email/get", { ids: [] }]], signal());
  expect(env.stalwart.sessionRequests).toBe(1);
  const request = env.stalwart.jmapRequests[0]!;
  expect(request.using).toEqual([using.core, using.mail]);
  expect(request.calls[0]![1]).toEqual({ ids: null, accountId });
  expect(request.user).toBe(username);
});

describe("callers that wait for the same session", () => {
  let answerSession: () => void;
  beforeEach(() => {
    env.stalwart.sessionReady = new Promise((resolve) => {
      answerSession = resolve;
    });
    env.stalwart.jmap = (calls) => calls.map(([name, , id]) => [name, {}, id]);
  });
  const read = (signal: AbortSignal) =>
    env.jmap.call(["mail"], [["Mailbox/get", {}]], signal);

  test("go on when the first one is cancelled", async () => {
    const first = new AbortController();
    const cancelled = codeOf(read(first.signal));
    const other = codeOf(read(signal()));
    await expect.poll(() => env.stalwart.sessionRequests).toBe(1);
    first.abort();
    answerSession();
    expect(await other).toBe("none");
    expect(await cancelled).toBe("UPSTREAM_UNAVAILABLE");
    expect(env.stalwart.sessionRequests).toBe(1);
  });

  test("a write that was cancelled there is not sent", async () => {
    const first = new AbortController();
    const attempt = fresh();
    const cancelled = codeOf(
      env.jmap.call(["mail"], [["Email/set", {}]], first.signal, { attempt }),
    );
    await expect.poll(() => env.stalwart.sessionRequests).toBe(1);
    first.abort();
    answerSession();
    expect(await cancelled).toBe("UPSTREAM_UNAVAILABLE");
    expect(attempt.dispatched).toBe(false);
    expect(env.stalwart.jmapRequests).toHaveLength(0);
  });

  test("stop waiting at the session's own deadline, and the next one asks again", async () => {
    env.jmap = new Jmap(env.config, env.credentials, { sessionTimeoutMs: 50 });
    expect(
      await Promise.all([codeOf(read(signal())), codeOf(read(signal()))]),
    ).toEqual(["TIMEOUT", "TIMEOUT"]);
    answerSession();
    expect(await codeOf(read(signal()))).toBe("none");
    expect(env.stalwart.sessionRequests).toBe(2);
  });
});

test("results are matched to calls by ID, not position", async () => {
  env.stalwart.jmap = (calls) =>
    calls
      .map(
        ([name, , id]) =>
          [name, { id }, id] as [string, Record<string, unknown>, string],
      )
      .reverse();
  const results = await env.jmap.call(
    ["mail"],
    [
      ["Mailbox/get", {}],
      ["Email/get", {}],
    ],
    signal(),
  );
  expect(results).toEqual([{ id: "c0" }, { id: "c1" }]);
});

test("an API URL on another origin is refused before the password is sent there", async () => {
  const original = env.stalwart.origin;
  env.stalwart.jmap = () => [];
  const spoofed = {
    ...session(original),
    apiUrl: "https://elsewhere.example.test/jmap/",
  };
  const jmap = new Jmap(env.config, env.credentials, {
    fetch: (async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input).endsWith("/jmap/session")
        ? Response.json(spoofed)
        : fetch(input, init)) as typeof fetch,
  });
  expect(
    await codeOf(jmap.call(["mail"], [["Mailbox/get", {}]], signal())),
  ).toBe("UPSTREAM_CHANGED");
});

test("a refused password is not sent again", async () => {
  // Stalwart bans an address after repeated failed sign-ins, and the
  // password can only change with a restart.
  env.stalwart.passwords.clear();
  for (let i = 0; i < 3; i++)
    expect(
      await codeOf(env.jmap.call(["mail"], [["Mailbox/get", {}]], signal())),
    ).toBe("AUTH_REQUIRED");
  expect(env.stalwart.refused).toBe(1);
});

test("a write refused for its password did not run", async () => {
  env.stalwart.jmap = () => new Response(null, { status: 401 });
  const attempt = fresh();
  expect(
    await codeOf(
      env.jmap.call(["mail"], [["Email/set", {}]], signal(), { attempt }),
    ),
  ).toBe("AUTH_REQUIRED");
  expect(attempt.dispatched).toBe(false);
  expect(
    await codeOf(env.jmap.call(["mail"], [["Mailbox/get", {}]], signal())),
  ).toBe("AUTH_REQUIRED");
  // Only the refused write reached the server.
  expect(env.stalwart.jmapRequests).toHaveLength(1);
});

test("method errors map to fixed codes", async () => {
  const cases: [string, string][] = [
    ["invalidArguments", "INVALID_REQUEST"],
    ["unknownMethod", "UPSTREAM_CHANGED"],
    ["forbidden", "WRITE_REJECTED"],
    ["anchorNotFound", "CURSOR_INVALID"],
    ["serverUnavailable", "UPSTREAM_UNAVAILABLE"],
  ];
  for (const [type, code] of cases) {
    env.stalwart.jmap = (calls) =>
      calls.map(([, , id]) => ["error", { type }, id]);
    expect(
      await codeOf(env.jmap.call(["mail"], [["Email/get", {}]], signal())),
    ).toBe(code);
  }
});

test("reads and writes fail differently once a request may have run", async () => {
  env.stalwart.jmap = () => new Response(null, { status: 503 });
  expect(
    await codeOf(env.jmap.call(["mail"], [["Email/get", {}]], signal())),
  ).toBe("UPSTREAM_UNAVAILABLE");
  const attempt = fresh();
  expect(
    await codeOf(
      env.jmap.call(["mail"], [["Email/set", {}]], signal(), { attempt }),
    ),
  ).toBe("WRITE_OUTCOME_UNKNOWN");
  expect(attempt.dispatched).toBe(true);
  env.stalwart.jmap = () => new Response("not json", { status: 200 });
  expect(
    await codeOf(
      env.jmap.call(["mail"], [["Email/set", {}]], signal(), {
        attempt: fresh(),
      }),
    ),
  ).toBe("WRITE_OUTCOME_UNKNOWN");
  env.stalwart.jmap = () => new Response(null, { status: 429 });
  expect(
    await codeOf(
      env.jmap.call(["mail"], [["Email/set", {}]], signal(), {
        attempt: fresh(),
      }),
    ),
  ).toBe("RATE_LIMITED");
  env.stalwart.jmap = (calls) =>
    calls.map(([, , id]) => ["error", { type: "serverFail" }, id]);
  expect(
    await codeOf(
      env.jmap.call(["mail"], [["Email/set", {}]], signal(), {
        attempt: fresh(),
      }),
    ),
  ).toBe("WRITE_OUTCOME_UNKNOWN");
});

describe("too many requests at once", () => {
  const busy = () =>
    Response.json(
      {
        type: "urn:ietf:params:jmap:error:limit",
        status: 400,
        detail:
          "The request exceeds the maximum number of concurrent requests.",
        limit: "maxConcurrentRequests",
      },
      { status: 400 },
    );
  const write = (signal: AbortSignal, attempt: Attempt) =>
    env.jmap.call(["mail"], [["Email/set", {}]], signal, { attempt });

  test("a request waits until Stalwart takes it", async () => {
    env.stalwart.jmap = (calls) =>
      env.stalwart.jmapRequests.length < 3
        ? busy()
        : calls.map(([name, , id]) => [name, {}, id]);
    expect(await codeOf(write(signal(), fresh()))).toBe("none");
    expect(env.stalwart.jmapRequests).toHaveLength(3);
  });

  test("a write that is cancelled while it waits was not sent", async () => {
    env.stalwart.jmap = busy;
    const cancel = new AbortController();
    const attempt = fresh();
    const cancelled = codeOf(write(cancel.signal, attempt));
    await expect.poll(() => env.stalwart.jmapRequests.length).toBe(1);
    await expect.poll(() => attempt.dispatched).toBe(false);
    cancel.abort();
    expect(await cancelled).toBe("UPSTREAM_UNAVAILABLE");
    expect(attempt.dispatched).toBe(false);
  });
});

test("a write that is too large for one request did not run", async () => {
  env.stalwart.jmap = () =>
    Response.json(
      {
        type: "urn:ietf:params:jmap:error:limit",
        status: 400,
        detail: "The request is larger than the server is willing to process.",
        limit: "maxSizeRequest",
      },
      { status: 400 },
    );
  const attempt = fresh();
  const text = "가".repeat(1000);
  const error = await env.jmap
    .call(["mail"], [["Email/set", { text }]], signal(), { attempt })
    .catch((error: unknown) => error);
  expect(error).toMatchObject({ code: "WRITE_REJECTED" });
  const { size } = (error as SafeError).details as { size: number };
  expect(size).toBeGreaterThan(3000);
  expect(size).toBeLessThan(3300);
  expect(attempt.dispatched).toBe(false);
  expect(env.stalwart.jmapRequests).toHaveLength(1);
});

test("a write records its methods and whether it was answered, nothing else", async () => {
  const { logger, records, flush } = captureLogs();
  env.stop();
  env = await signedIn({ logger });
  env.stalwart.jmap = (calls) =>
    calls.map(([name, , id]) => [
      name,
      { created: { x: { id: "secret-id" } } },
      id,
    ]);
  await env.jmap.call(
    ["mail"],
    [["Email/set", { create: { x: { subject: "private" } } }]],
    signal(),
    {
      attempt: fresh(),
    },
  );
  await flush();
  const write = records.find((record) => record.event === "upstream.write");
  expect(write).toMatchObject({
    methods: ["Email/set"],
    confirmed: true,
    http_status: 200,
  });
  expect(JSON.stringify(records)).not.toMatch(
    /secret-id|private|app-password-synthetic/,
  );
});

test("a refused password is logged once, without the account", async () => {
  const { logger, records, flush } = captureLogs();
  env.stop();
  env = await signedIn({ logger });
  env.stalwart.passwords.clear();
  for (let i = 0; i < 2; i++)
    await env.jmap
      .call(["mail"], [["Mailbox/get", {}]], signal())
      .catch(() => {});
  await flush();
  expect(records.filter((record) => record.event === "auth.rejected")).toEqual([
    expect.objectContaining({ event: "auth.rejected", level: "error" }),
  ]);
  expect(JSON.stringify(records)).not.toMatch(/tester|app-password/);
});
