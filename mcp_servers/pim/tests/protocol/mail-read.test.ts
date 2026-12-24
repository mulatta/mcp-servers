import { afterEach, beforeEach, describe, expect, test } from "vitest";
import { connected, type Connected } from "../fixtures/client.ts";
import type { MethodCall } from "../fixtures/stalwart.ts";

let env: Connected;
beforeEach(async () => {
  env = await connected();
});
afterEach(() => env.stop());

const email = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  threadId: `t-${id}`,
  mailboxIds: { m1: true },
  keywords: { $seen: true, "$label:work": true, $forwarded: true },
  from: [{ name: "Sender", email: "sender@example.test" }],
  to: [{ name: null, email: "tester@example.test" }],
  subject: `Subject ${id}`,
  receivedAt: "2026-11-01T10:00:00Z",
  preview: "Preview text",
  hasAttachment: false,
  size: 1200,
  ...extra,
});
const summary = (id: string) => ({
  email_id: id,
  thread_id: `t-${id}`,
  mailbox_ids: ["m1"],
  from: [{ name: "Sender", email: "sender@example.test" }],
  to: [{ name: null, email: "tester@example.test" }],
  subject: `Subject ${id}`,
  received_at: "2026-11-01T10:00:00Z",
  preview: "Preview text",
  has_attachment: false,
  size: 1200,
  flags: { seen: true, flagged: false, answered: false, draft: false },
  tags: ["work"],
  keywords: ["$forwarded"],
});

/** Answers each method with the given arguments. */
const answer =
  (byMethod: Record<string, Record<string, unknown>>) =>
  (calls: MethodCall[]) =>
    calls.map(([name, , id]): MethodCall => [name, byMethod[name] ?? {}, id]);

describe("pim_search_emails", () => {
  test("builds one query and returns summaries newest first", async () => {
    env.stalwart.jmap = answer({
      "Email/query": {
        ids: ["e1", "e2"],
        position: 0,
        total: 2,
        queryState: "q",
      },
      "Email/get": { list: [email("e1"), email("e2")], notFound: [] },
      "Mailbox/get": { list: [{ id: "m1", role: null }], notFound: [] },
    });
    const result = await env.call("pim_search_emails", {
      mailbox_id: "m1",
      text: "invoice",
      from: "billing@example.test",
      after: "2026-10-01T00:00:00Z",
      tag: "work",
      unread: true,
      limit: 2,
    });
    expect(result.structured).toEqual({
      items: [summary("e1"), summary("e2")],
      total: 2,
      next_cursor: null,
    });
    const [[query, queryArgs], [get, getArgs]] = env.stalwart.jmapRequests[0]!
      .calls as [MethodCall, MethodCall];
    expect(query).toBe("Email/query");
    expect(queryArgs).toMatchObject({
      filter: {
        operator: "AND",
        conditions: [
          { inMailbox: "m1" },
          {
            operator: "OR",
            conditions: [{ text: "en:invoice" }, { text: "ko:invoice" }],
          },
          { from: "billing@example.test" },
          { after: "2026-10-01T00:00:00Z" },
          { hasKeyword: "$label:work" },
          { notKeyword: "$seen" },
        ],
      },
      sort: [{ property: "receivedAt", isAscending: false }],
      position: 0,
      limit: 2,
      calculateTotal: true,
    });
    expect(get).toBe("Email/get");
    expect(getArgs["#ids"]).toEqual({
      resultOf: "c0",
      name: "Email/query",
      path: "/ids",
    });
  });

  test("looks for words in English and in every other language", async () => {
    env.stalwart.jmap = answer({
      "Email/query": { ids: [], position: 0, total: 0, queryState: "q" },
      "Email/get": { list: [], notFound: [] },
    });
    await env.call("pim_search_emails", { subject: "it: meeting" });
    expect(env.stalwart.jmapRequests[0]!.calls[0]![1].filter).toEqual({
      operator: "AND",
      conditions: [
        {
          operator: "OR",
          conditions: [
            { subject: "en:it: meeting" },
            { subject: "ko:it: meeting" },
          ],
        },
      ],
    });
  });

  const found = (...ids: string[]) =>
    answer({
      "Email/query": { ids, position: 0, total: 3, queryState: "q" },
      "Email/get": { list: ids.map((id) => email(id)), notFound: [] },
      "Mailbox/get": { list: [{ id: "m1", role: null }], notFound: [] },
    });
  const queried = (request = 0) =>
    env.stalwart.jmapRequests[request]!.calls[0]![1];

  test.each([
    ["received", [{ property: "receivedAt" }]],
    ["sent", [{ property: "sentAt" }, { property: "receivedAt" }]],
    ["size", [{ property: "size" }, { property: "receivedAt" }]],
    ["from", [{ property: "from" }, { property: "receivedAt" }]],
    ["to", [{ property: "to" }, { property: "receivedAt" }]],
    ["subject", [{ property: "subject" }, { property: "receivedAt" }]],
  ])("sorts by %s and then newest received first", async (sort, wanted) => {
    env.stalwart.jmap = found("e1");
    for (const input of [{ sort }, { sort, order: "asc" }])
      await env.call("pim_search_emails", input);
    for (const [request, isAscending] of [false, true].entries())
      expect(queried(request).sort).toEqual(
        wanted.map((comparator, index) => ({
          ...comparator,
          isAscending: index === 0 && isAscending,
        })),
      );
  });

  test("combines the filters", async () => {
    env.stalwart.jmap = found("e1");
    await env.call("pim_search_emails", {
      cc: "Dana",
      bcc: "reader@example.test",
      body: "invoice",
      min_size: 0,
      max_size: 2_000,
      keyword: "$forwarded",
      not_in_mailbox_id: "m1",
    });
    const { operator, conditions } = queried().filter as Record<string, any>;
    expect(operator).toBe("AND");
    expect(conditions).toHaveLength(7);
    expect(conditions).toEqual(
      expect.arrayContaining([
        { cc: "Dana" },
        { bcc: "reader@example.test" },
        {
          operator: "OR",
          conditions: [{ body: "en:invoice" }, { body: "ko:invoice" }],
        },
        { minSize: 0 },
        { maxSize: 2_000 },
        { hasKeyword: "$forwarded" },
        { operator: "NOT", conditions: [{ inMailbox: "m1" }] },
      ]),
    );
  });

  test("takes every keyword that a result shows", async () => {
    const keyword = "검토 중";
    env.stalwart.jmap = answer({
      "Email/query": { ids: ["e1"], position: 0, total: 1, queryState: "q" },
      "Email/get": { list: [email("e1", { keywords: { [keyword]: true } })] },
    });
    const shown = await env.call("pim_search_emails", {});
    expect(shown.structured!.items[0].keywords).toEqual([keyword]);
    await env.call("pim_search_emails", { keyword });
    expect(queried(1).filter).toEqual({
      operator: "AND",
      conditions: [{ hasKeyword: keyword }],
    });
  });

  test.each(["mailbox_id", "not_in_mailbox_id"])(
    "refuses a %s that names no mailbox",
    async (filter) => {
      env.stalwart.jmap = (calls) =>
        found("e1")(calls).map(([name, args, id]) =>
          name === "Mailbox/get"
            ? [name, { list: [{ id: "m1" }, { id: "eaaaaac" }] }, id]
            : [name, args, id],
        );
      for (const mailbox of ["m2", "eaaaaac"])
        expect(
          (await env.call("pim_search_emails", { [filter]: mailbox })).error
            ?.code,
        ).toBe("NOT_FOUND");
    },
  );

  test("a cursor belongs to one order and one set of filters", async () => {
    env.stalwart.jmap = found("e1");
    const search = { sort: "from", order: "asc", max_size: 2_000 };
    const { structured } = await env.call("pim_search_emails", search);
    const cursor = structured!.next_cursor as string;
    for (const other of [
      { ...search, sort: "to" },
      { ...search, order: "desc" },
      { ...search, max_size: 2_001 },
      { sort: "from", order: "asc" },
    ])
      expect(
        (await env.call("pim_search_emails", { ...other, cursor })).error?.code,
      ).toBe("CURSOR_INVALID");
    await env.call("pim_search_emails", { ...search, cursor });
    expect(queried(1).position).toBe(1);
  });

  test("pages with a cursor tied to the same search", async () => {
    env.stalwart.jmap = answer({
      "Email/query": { ids: ["e1"], position: 0, total: 3, queryState: "q" },
      "Email/get": { list: [email("e1")], notFound: [] },
    });
    const first = await env.call("pim_search_emails", { text: "x", limit: 1 });
    const cursor = first.structured!.next_cursor as string;
    expect(cursor).toEqual(expect.any(String));
    env.stalwart.jmap = answer({
      "Email/query": { ids: ["e2"], position: 1, total: 3, queryState: "q" },
      "Email/get": { list: [email("e2")], notFound: [] },
    });
    await env.call("pim_search_emails", { text: "x", limit: 1, cursor });
    expect(env.stalwart.jmapRequests[1]!.calls[0]![1].position).toBe(1);
    const other = await env.call("pim_search_emails", {
      text: "y",
      limit: 1,
      cursor,
    });
    expect(other.error?.code).toBe("CURSOR_INVALID");
    const garbage = await env.call("pim_search_emails", { cursor: "nonsense" });
    expect(garbage.error?.code).toBe("CURSOR_INVALID");
  });

  test("a search without conditions sends no filter", async () => {
    env.stalwart.jmap = answer({
      "Email/query": { ids: [], position: 0, total: 0, queryState: "q" },
      "Email/get": { list: [], notFound: [] },
    });
    await env.call("pim_search_emails", {});
    expect("filter" in env.stalwart.jmapRequests[0]!.calls[0]![1]).toBe(false);
  });

  test("an email that vanished between query and get is skipped", async () => {
    env.stalwart.jmap = answer({
      "Email/query": {
        ids: ["e1", "gone"],
        position: 0,
        total: 2,
        queryState: "q",
      },
      "Email/get": { list: [email("e1")], notFound: ["gone"] },
    });
    const result = await env.call("pim_search_emails", {});
    expect(result.structured!.items).toHaveLength(1);
  });

  test("rejects malformed input before any request", async () => {
    for (const args of [
      { after: "yesterday" },
      { tag: "has space" },
      { limit: 0 },
      { sort: "cc" },
      { order: "newest" },
      { keyword: "" },
      { min_size: 3_000_000_000 },
      { max_size: 0 },
    ]) {
      const result = await env.client.callTool({
        name: "pim_search_emails",
        arguments: args,
      });
      expect(result.isError).toBe(true);
    }
    expect(env.stalwart.jmapRequests).toHaveLength(0);
  });
});

describe("pim_get_email", () => {
  test("returns headers, plain text body and attachment metadata", async () => {
    env.stalwart.jmap = answer({
      "Email/query": { ids: ["e1"] },
      "Email/get": {
        notFound: [],
        list: [
          email("e1", {
            cc: null,
            bcc: null,
            replyTo: [{ name: "Help", email: "help@example.test" }],
            sentAt: "2026-11-01T09:59:00+09:00",
            messageId: ["m1@example.test"],
            inReplyTo: null,
            references: null,
            textBody: [{ partId: "1", type: "text/plain" }],
            bodyValues: {
              "1": {
                value: "Hello\nWorld",
                isTruncated: false,
                isEncodingProblem: false,
              },
            },
            attachments: [
              {
                partId: "2",
                blobId: "b2",
                name: "a.pdf",
                type: "application/pdf",
                size: 900,
                disposition: "attachment",
              },
            ],
          }),
        ],
      },
    });
    const result = await env.call("pim_get_email", { email_id: "e1" });
    expect(result.structured).toEqual({
      ...summary("e1"),
      cc: [],
      bcc: [],
      reply_to: [{ name: "Help", email: "help@example.test" }],
      sent_at: "2026-11-01T09:59:00+09:00",
      message_id: "m1@example.test",
      in_reply_to: [],
      references: [],
      body: {
        text: "Hello\nWorld",
        format: "text",
        truncated: false,
        undecoded: false,
      },
      attachments: [
        { blob_id: "b2", name: "a.pdf", type: "application/pdf", size: 900 },
      ],
    });
    const args = env.stalwart.jmapRequests[0]!.calls[0]![1];
    expect(args).toMatchObject({ ids: ["e1"], fetchTextBodyValues: true });
    expect(args).not.toHaveProperty("maxBodyValueBytes");
    expect(args).not.toHaveProperty("fetchHTMLBodyValues");
  });

  const written = (values: Record<string, string>, more: object) =>
    email("e1", {
      cc: null,
      bcc: null,
      replyTo: null,
      sentAt: null,
      messageId: null,
      inReplyTo: null,
      references: null,
      textBody: [{ partId: "1", type: "text/plain" }],
      bodyValues: Object.fromEntries(
        Object.entries(values).map(([partId, value]) => [
          partId,
          { value, isTruncated: false },
        ]),
      ),
      attachments: [],
      ...more,
    });
  const read = (found: object, args: Record<string, unknown> = {}) => {
    env.stalwart.jmap = answer({
      "Email/query": { ids: ["e1"] },
      "Email/get": { list: [found] },
    });
    return env.call("pim_get_email", { email_id: "e1", ...args });
  };

  test("include_html adds the HTML as it is stored", async () => {
    const html = '<p style="color: red">Hi &amp; bye</p>\n';
    const page = { partId: "2", type: "text/html" };
    const text = { partId: "1", type: "text/plain" };
    const values = { "1": "Hi & bye", "2": html, "3": "<p>more</p>" };
    const one = await read(written(values, { htmlBody: [page] }), {
      include_html: true,
    });
    expect(one.structured!.body).toEqual({
      text: "Hi & bye",
      format: "text",
      truncated: false,
      undecoded: false,
      html,
    });
    expect(env.stalwart.jmapRequests[0]!.calls[0]![1]).toMatchObject({
      fetchHTMLBodyValues: true,
    });
    const several = await read(
      written(values, { htmlBody: [text, page, { ...page, partId: "3" }] }),
      { include_html: true },
    );
    expect(several.structured!.body.html).toBe(`${html}\n<p>more</p>`);
    const none = await read(written(values, { htmlBody: [text] }), {
      include_html: true,
    });
    expect(none.structured!.body.html).toBeNull();
  });

  test("says when only the HTML was cut", async () => {
    const found = written(
      {},
      {
        htmlBody: [{ partId: "2", type: "text/html" }],
        bodyValues: {
          "1": { value: "Hi", isTruncated: false },
          "2": { value: "<p>H...", isTruncated: true },
        },
      },
    );
    const args = { max_body_bytes: 1000 };
    expect(
      (await read(found, { ...args, include_html: true })).structured!.body
        .truncated,
    ).toBe(true);
    expect(env.stalwart.jmapRequests[0]!.calls[0]![1]).toMatchObject({
      maxBodyValueBytes: 1000,
    });
  });

  test.each([
    ["charset", { value: "Dear \uFFFD\uFFFD" }],
    ["encoding", { value: "Dear", isEncodingProblem: true }],
  ])("says when Stalwart could not read the %s", async (_what, value) => {
    const damaged = { isTruncated: false, ...value };
    const whole = { value: "Dear all", isTruncated: false };
    const undecoded = async (text: object, html: object, args = {}) => {
      const found = written(
        {},
        {
          htmlBody: [{ partId: "2", type: "text/html" }],
          bodyValues: { "1": text, "2": html },
        },
      );
      return (await read(found, args)).structured!.body.undecoded;
    };
    expect(await undecoded(damaged, whole)).toBe(true);
    expect(await undecoded(whole, damaged, { include_html: true })).toBe(true);
    expect(await undecoded(whole, whole, { include_html: true })).toBe(false);
  });

  const korean = '<meta charset="euc-kr"><p>KRW 3\u00f5</p>';
  test.each<[string, string | null, string, boolean]>([
    ["only the HTML names another charset", "us-ascii", korean, true],
    ["nothing outside the HTML names one", null, korean, true],
    ["the header names a charset too", "utf-8", korean, false],
    [
      "the HTML names UTF-8",
      "us-ascii",
      korean.replace("euc-kr", "UTF-8"),
      false,
    ],
    [
      "every letter is the same in both",
      "us-ascii",
      korean.replace("\u00f5", ""),
      false,
    ],
  ])("undecoded when %s", async (_what, charset, value, undecoded) => {
    const found = written(
      { "1": value },
      { textBody: [{ partId: "1", type: "text/html", charset, headers: [] }] },
    );
    expect((await read(found)).structured!.body.undecoded).toBe(undecoded);
  });

  test("is refused when the answer would pass 16 MiB, and never cut", async () => {
    const whole = await read(written({ "1": "x".repeat(8_300_000) }, {}));
    expect(whole.structured!.body.text).toHaveLength(8_300_000);
    const text = "\n".repeat(6_000_000);
    const { error } = await read(written({ "1": text }, {}));
    expect(error).toMatchObject({
      code: "RESULT_TOO_LARGE",
      details: { limit: 16_773_120 },
    });
    expect(error!.details!.size).toBeGreaterThan(5 * 6_000_000);
  });

  test("an HTML-only body is converted to text", async () => {
    env.stalwart.jmap = answer({
      "Email/query": { ids: ["e1"] },
      "Email/get": {
        notFound: [],
        list: [
          email("e1", {
            cc: null,
            bcc: null,
            replyTo: null,
            sentAt: null,
            messageId: null,
            inReplyTo: null,
            references: null,
            textBody: [{ partId: "1", type: "text/html" }],
            bodyValues: {
              "1": {
                value:
                  "<html><style>p{}</style><p>Hi&nbsp;there &amp; you</p><p>Line<br>two</p><script>x()</script></html>",
                isTruncated: true,
                isEncodingProblem: false,
              },
            },
            attachments: [],
          }),
        ],
      },
    });
    const result = await env.call("pim_get_email", {
      email_id: "e1",
      max_body_bytes: 5000,
    });
    expect(result.structured!.body).toEqual({
      text: "Hi there & you\nLine\ntwo",
      format: "html_converted",
      truncated: true,
      undecoded: false,
    });
  });

  test.each(["<", "<head", " "])(
    "HTML of many %j does not hold up the server",
    async (piece) => {
      env.stalwart.jmap = answer({
        "Email/query": { ids: ["e1"] },
        "Email/get": {
          notFound: [],
          list: [
            email("e1", {
              sentAt: null,
              messageId: null,
              inReplyTo: null,
              references: null,
              textBody: [{ partId: "1", type: "text/html" }],
              bodyValues: {
                "1": {
                  value: `${piece.repeat(60_000)}end`,
                  isTruncated: false,
                },
              },
              attachments: [],
            }),
          ],
        },
      });
      const started = performance.now();
      const { structured } = await env.call("pim_get_email", {
        email_id: "e1",
      });
      expect(structured!.body.text).toMatch(/end$/);
      expect(performance.now() - started).toBeLessThan(1000);
    },
  );

  test("an unknown email is NOT_FOUND", async () => {
    env.stalwart.jmap = answer({
      "Email/query": { ids: [] },
      "Email/get": { list: [], notFound: ["zz"] },
    });
    expect(
      (await env.call("pim_get_email", { email_id: "zz" })).error?.code,
    ).toBe("NOT_FOUND");
  });

  test("the ID of a thread is NOT_FOUND, though Stalwart answers for it", async () => {
    env.stalwart.jmap = answer({
      "Email/query": { ids: ["e1"] },
      "Email/get": { list: [email("t1")], notFound: [] },
    });
    expect(
      (await env.call("pim_get_email", { email_id: "t1" })).error?.code,
    ).toBe("NOT_FOUND");
  });
});

describe("pim_get_thread", () => {
  test("returns the thread's emails oldest first", async () => {
    env.stalwart.jmap = answer({
      "Thread/get": {
        list: [{ id: "t1", emailIds: ["e1", "e2"] }],
        notFound: [],
      },
      "Email/get": { list: [email("e1"), email("e2")], notFound: [] },
    });
    const result = await env.call("pim_get_thread", { thread_id: "t1" });
    expect(result.structured).toEqual({
      thread_id: "t1",
      items: [summary("e1"), summary("e2")],
    });
    const calls = env.stalwart.jmapRequests[0]!.calls;
    expect(calls[1]![1]["#ids"]).toEqual({
      resultOf: "c0",
      name: "Thread/get",
      path: "/list/*/emailIds",
    });
  });

  test("the ID of an email is NOT_FOUND, though Stalwart answers for it", async () => {
    env.stalwart.jmap = answer({
      "Thread/get": { list: [{ id: "eaaaaac", emailIds: ["e1"] }] },
      "Email/get": { list: [email("e1")], notFound: [] },
    });
    expect(
      (await env.call("pim_get_thread", { thread_id: "eaaaaac" })).error?.code,
    ).toBe("NOT_FOUND");
  });

  test("an unknown thread is NOT_FOUND", async () => {
    env.stalwart.jmap = answer({
      "Thread/get": { list: [], notFound: ["t9"] },
      "Email/get": { list: [], notFound: [] },
    });
    expect(
      (await env.call("pim_get_thread", { thread_id: "t9" })).error?.code,
    ).toBe("NOT_FOUND");
  });
});

test("pim_list_identities lists sending identities", async () => {
  env.stalwart.jmap = answer({
    "Identity/get": {
      list: [
        {
          id: "i1",
          name: "Tester",
          email: "tester@example.test",
          replyTo: null,
          bcc: null,
          mayDelete: false,
        },
      ],
      notFound: [],
    },
  });
  const result = await env.call("pim_list_identities");
  expect(result.structured).toEqual({
    items: [
      { identity_id: "i1", name: "Tester", email: "tester@example.test" },
    ],
  });
  expect(env.stalwart.jmapRequests[0]!.using).toContain(
    "urn:ietf:params:jmap:submission",
  );
});
