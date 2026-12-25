import { expect, test } from "vitest";
import { Paginator } from "../../src/pagination.ts";
import { readTools } from "../../src/request.ts";
import { libraryServer } from "../fixtures/library-server.ts";

const signal = () => new AbortController().signal;
const { parse } = readTools.youtube_get_watch_later;

test("cursor lifetime is five minutes even if session remains current", async () => {
  const f = await libraryServer({ pages: [4] });
  let now = 0;
  const pager = new Paginator(f.sessions, { now: () => now });
  try {
    const result = await pager.read(parse({ limit: 1 }), signal());
    now = 300_000;
    await expect(
      pager.read(parse({ limit: 1, cursor: result.next_cursor! }), signal()),
    ).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    expect(pager.usage.states).toBe(0);
  } finally {
    f.close();
  }
});

test("state count uses LRU and accounts for buffered and cached bytes", async () => {
  const f = await libraryServer({ pages: [10] });
  const pager = new Paginator(f.sessions, { maxStates: 3, maxBytes: 20_000 });
  try {
    const a = await pager.read(parse({ limit: 1 }), signal());
    const b = await pager.read(parse({ limit: 1 }), signal());
    await pager.read(parse({ limit: 1, cursor: a.next_cursor! }), signal());
    await pager.read(parse({ limit: 1 }), signal());
    expect(pager.usage.states).toBe(3);
    expect(pager.usage.bytes).toBeLessThanOrEqual(20_000);
    await expect(
      pager.read(parse({ limit: 1, cursor: b.next_cursor! }), signal()),
    ).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    const tiny = new Paginator(f.sessions, { maxBytes: 32 });
    await expect(
      tiny.read(parse({ limit: 1 }), signal()),
    ).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    expect(tiny.usage.bytes).toBe(0);
  } finally {
    f.close();
  }
});

test("default cap retains at most 128 cursor states", async () => {
  const f = await libraryServer({ pages: [2] });
  const pager = new Paginator(f.sessions);
  try {
    for (let i = 0; i < 130; i++)
      await pager.read(parse({ limit: 1 }), signal());
    expect(pager.usage.states).toBe(128);
    expect(pager.usage.bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
  } finally {
    f.close();
  }
});

test("three additional upstream requests per page leave a usable cursor", async () => {
  const f = await libraryServer({ pages: [0, 0, 0, 0, 1] });
  const pager = new Paginator(f.sessions);
  try {
    const a = await pager.read(parse({ limit: 1 }), signal());
    expect(a.items).toEqual([]);
    expect(a.has_more).toBe(true);
    expect(f.reads).toBe(4);
    const b = await pager.read(
      parse({ limit: 1, cursor: a.next_cursor! }),
      signal(),
    );
    expect(b.items).toHaveLength(1);
    expect(f.reads).toBe(5);
  } finally {
    f.close();
  }
});

test("auth refresh discards cursors without replay and invalidation releases state", async () => {
  const f = await libraryServer({ pages: [1, 1] });
  const pager = new Paginator(f.sessions);
  try {
    const a = await pager.read(parse({ limit: 1 }), signal());
    f.authFailures = 1;
    await expect(
      pager.read(parse({ limit: 1, cursor: a.next_cursor! }), signal()),
    ).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
    expect(f.reads).toBe(2);
    expect(f.browser.discoveries).toBe(2);
    expect(pager.usage.states).toBe(0);
    await pager.read(parse({ limit: 1 }), signal());
    f.sessions.invalidate();
    expect(pager.usage.states).toBe(0);
  } finally {
    f.close();
  }
});

test("account-change lock remains authoritative for previously issued cursors", async () => {
  const f = await libraryServer({ pages: [2] });
  const pager = new Paginator(f.sessions);
  try {
    const first = await pager.read(parse({ limit: 1 }), signal());
    f.accountId = "UCbbbbbbbbbbbbbbbbbbbbbb";
    f.authFailures = 1;
    await expect(
      pager.read(parse({ limit: 1 }), signal()),
    ).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
    await expect(
      pager.read(parse({ limit: 1, cursor: first.next_cursor! }), signal()),
    ).rejects.toMatchObject({ code: "ACCOUNT_CHANGED" });
  } finally {
    f.close();
  }
});

test("cancellation prevents later pages and cached continuation replay", async () => {
  const f = await libraryServer({ pages: [1, 1] });
  const pager = new Paginator(f.sessions);
  try {
    const a = await pager.read(parse({ limit: 1 }), signal());
    const controller = new AbortController();
    controller.abort();
    await expect(
      pager.read(
        parse({ limit: 1, cursor: a.next_cursor! }),
        controller.signal,
      ),
    ).rejects.toBeDefined();
    expect(f.reads).toBe(1);
  } finally {
    f.close();
  }
});

test("a filtered call finds a match past the fourth page", async () => {
  const f = await libraryServer({ pages: [1, 1, 1, 1, 1, 1] });
  const pager = new Paginator(f.sessions);
  try {
    const found = await pager.read(
      parse({ title_contains: "fixture 5", limit: 1 }),
      signal(),
    );
    expect(found.items).toMatchObject([{ title: "Fixture 5" }]);
    expect(found.has_more).toBe(false);
    expect(f.reads).toBe(6);
  } finally {
    f.close();
  }
});

test("a filter without a match reads the whole list and ends", async () => {
  const f = await libraryServer({ pages: [2, 2, 2, 2, 2, 2] });
  const pager = new Paginator(f.sessions);
  try {
    expect(
      await pager.read(parse({ title_contains: "absent" }), signal()),
    ).toMatchObject({ items: [], next_cursor: null, has_more: false });
    expect(f.reads).toBe(6);
  } finally {
    f.close();
  }
});

test("a filtered call starts no page 15 seconds after it began", async () => {
  const f = await libraryServer({ pages: [1, 1, 1, 1, 1] });
  const pager = new Paginator(f.sessions, { now: () => f.reads * 5_000 });
  try {
    const first = await pager.read(
      parse({ title_contains: "fixture 4" }),
      signal(),
    );
    expect(first).toMatchObject({ items: [], has_more: true });
    expect(f.reads).toBe(3);
    const second = await pager.read(
      parse({ title_contains: "fixture 4", cursor: first.next_cursor! }),
      signal(),
    );
    expect(second.items).toMatchObject([{ title: "Fixture 4" }]);
    expect(second.has_more).toBe(false);
  } finally {
    f.close();
  }
});

test("a filtered call whose time is gone reads one page and still advances", async () => {
  const f = await libraryServer({ pages: [1, 1, 1] });
  let now = 0;
  const pager = new Paginator(f.sessions, { now: () => now });
  const slow = (args: object) => {
    const call = pager.read(
      parse({ title_contains: "fixture 2", ...args }),
      signal(),
    );
    now += 20_000;
    return call;
  };
  try {
    const first = await slow({});
    expect(first).toMatchObject({ items: [], has_more: true });
    expect(f.reads).toBe(1);
    const second = await slow({ cursor: first.next_cursor });
    expect(second).toMatchObject({ items: [], has_more: true });
    expect(f.reads).toBe(2);
    const third = await slow({ cursor: second.next_cursor });
    expect(third.items).toMatchObject([{ title: "Fixture 2" }]);
    expect(third.has_more).toBe(false);
  } finally {
    f.close();
  }
});

test("a filtered read that lost a page continues without a gap or repeat", async () => {
  const f = await libraryServer({ pages: [4, 4, 4, 4, 4] });
  const pager = new Paginator(f.sessions);
  const page = (cursor?: string) =>
    pager.read(
      parse({ title_contains: "1", limit: 2, ...(cursor ? { cursor } : {}) }),
      signal(),
    );
  const titles = [];
  try {
    let result = await page();
    titles.push(...result.items.map((x) => "title" in x && x.title));
    f.failedRead = 4;
    await expect(page(result.next_cursor!)).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
    while (result.next_cursor) {
      result = await page(result.next_cursor);
      titles.push(...result.items.map((x) => "title" in x && x.title));
    }
    expect(titles).toEqual(
      [1, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19].map((n) => `Fixture ${n}`),
    );
  } finally {
    f.close();
  }
});
