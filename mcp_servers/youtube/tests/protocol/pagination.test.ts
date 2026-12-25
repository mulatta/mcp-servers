import { expect, test } from "vitest";
import { Paginator } from "../../src/pagination.ts";
import { readTools } from "../../src/request.ts";
import { libraryServer } from "../fixtures/library-server.ts";

const signal = () => new AbortController().signal;
const { parse } = readTools.youtube_get_watch_later;

test("100 upstream items with limit 20 retain leftovers, order, duplicates and replay", async () => {
  const f = await libraryServer({ pages: [100, 3] });
  const pager = new Paginator(f.sessions);
  try {
    let result = await pager.read(parse({ limit: 20 }), signal());
    const all = [...result.items];
    const cursor = result.next_cursor!;
    const [a, b] = await Promise.all([
      pager.read(parse({ limit: 20, cursor }), signal()),
      pager.read(parse({ limit: 20, cursor }), signal()),
    ]);
    expect(a).toEqual(b);
    expect(await pager.read(parse({ limit: 20, cursor }), signal())).toEqual(a);
    expect(f.reads).toBe(1);
    result = a;
    all.push(...result.items);
    while (result.next_cursor) {
      result = await pager.read(
        parse({ limit: 20, cursor: result.next_cursor }),
        signal(),
      );
      all.push(...result.items);
    }
    expect(all).toHaveLength(103);
    expect(all.map((x) => "title" in x && x.title)).toEqual(
      Array.from({ length: 103 }, (_, i) => `Fixture ${i}`),
    );
    expect(f.reads).toBe(2);
    expect(result.has_more).toBe(false);
    expect(JSON.stringify(all)).not.toContain("SAPISID");
  } finally {
    f.close();
  }
});

test("cursor arguments, missing state and restart are distinguished", async () => {
  const f = await libraryServer({ pages: [4] });
  const pager = new Paginator(f.sessions);
  try {
    const { next_cursor: cursor } = await pager.read(
      parse({ limit: 1 }),
      signal(),
    );
    for (const [tool, args] of [
      ["youtube_get_watch_later", { limit: 2, cursor: cursor! }],
      ["youtube_get_liked_videos", { limit: 1, cursor: cursor! }],
    ] as const)
      await expect(
        pager.read(readTools[tool].parse(args), signal()),
      ).rejects.toMatchObject({
        code: "CURSOR_INVALID",
      });
    await expect(
      new Paginator(f.sessions).read(
        parse({ limit: 1, cursor: cursor! }),
        signal(),
      ),
    ).rejects.toMatchObject({ code: "CURSOR_EXPIRED" });
  } finally {
    f.close();
  }
});

test("empty intermediate pages can be followed without dropping later items", async () => {
  const f = await libraryServer({ pages: [1, 0, 0, 1] });
  const pager = new Paginator(f.sessions);
  try {
    const result = await pager.read(parse({ limit: 2 }), signal());
    expect(result.items.map((x) => "title" in x && x.title)).toEqual([
      "Fixture 0",
      "Fixture 1",
    ]);
    expect(result.next_cursor).toBeNull();
  } finally {
    f.close();
  }
});

const titles = (count: number) =>
  Array.from({ length: count }, (_, i) => `Fixture ${i}`);

test("a cursor survives a failed page and its retry loses and repeats nothing", async () => {
  const f = await libraryServer({ pages: [4, 1, 1, 1] });
  const pager = new Paginator(f.sessions);
  try {
    const first = await pager.read(parse({ limit: 3 }), signal());
    const next = parse({ limit: 3, cursor: first.next_cursor! });
    f.failedRead = 3;
    await expect(pager.read(next, signal())).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
    expect(f.reads).toBe(3);
    const second = await pager.read(next, signal());
    const last = await pager.read(
      parse({ limit: 3, cursor: second.next_cursor! }),
      signal(),
    );
    expect(
      [first, second, last].flatMap((page) =>
        page.items.map((x) => "title" in x && x.title),
      ),
    ).toEqual(titles(7));
    expect(last.has_more).toBe(false);
  } finally {
    f.close();
  }
});

test("a cursor survives the cancellation of one of its concurrent callers", async () => {
  const f = await libraryServer({ pages: [3, 3] });
  const pager = new Paginator(f.sessions);
  try {
    const first = await pager.read(parse({ limit: 2 }), signal());
    const next = parse({ limit: 2, cursor: first.next_cursor! });
    f.stall = true;
    const cancelled = new AbortController();
    const calls = [
      pager.read(next, cancelled.signal),
      pager.read(next, signal()),
    ];
    const settled = Promise.allSettled(calls);
    await expect.poll(() => f.reads).toBe(2);
    cancelled.abort();
    expect((await settled)[0]!.status).toBe("rejected");
    f.stall = false;
    const [a, b] = await Promise.all([
      pager.read(next, signal()),
      pager.read(next, signal()),
    ]);
    expect(a).toEqual(b);
    const last = await pager.read(
      parse({ limit: 2, cursor: a.next_cursor! }),
      signal(),
    );
    expect(
      [first, a, last].flatMap((page) =>
        page.items.map((x) => "title" in x && x.title),
      ),
    ).toEqual(titles(6));
  } finally {
    f.close();
  }
});
