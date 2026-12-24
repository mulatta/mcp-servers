import { expect, test } from "vitest";
import { Paginator } from "../../src/pagination.ts";
import { readTools } from "../../src/request.ts";
import type { Result } from "../../src/youtube/normalize.ts";
import { libraryServer } from "../fixtures/library-server.ts";

const signal = () => new AbortController().signal;
const search = (args: { limit?: number; cursor?: string } = {}) =>
  readTools.youtube_get_channel_videos.parse({
    channel_id: "UCfixture000000000000001",
    query: "words",
    ...args,
  });

const videoId = (n: number) => `v${String(n).padStart(10, "0")}`;
const videos = (result: Result) =>
  result.items.map((item) =>
    "video_id" in item && item.video_id ? Number(item.video_id.slice(1)) : null,
  );

function searchServer(pages: (number | null)[][], onPage = (_: number) => {}) {
  return libraryServer({
    onChannelSearch(body) {
      const index = Number(body.continuation ?? 0);
      onPage(index);
      const contents: unknown[] = pages[index]!.map((n) => ({
        videoRenderer:
          n === null ? { isPlayable: false } : { videoId: videoId(n) },
      }));
      if (index + 1 < pages.length)
        contents.push({
          continuationItemRenderer: {
            continuationEndpoint: {
              continuationCommand: { token: String(index + 1) },
            },
          },
        });
      return index
        ? {
            onResponseReceivedActions: [
              {
                appendContinuationItemsAction: { continuationItems: contents },
              },
            ],
          }
        : {
            contents: {
              twoColumnBrowseResultsRenderer: {
                tabs: [
                  {
                    expandableTabRenderer: {
                      selected: true,
                      content: { sectionListRenderer: { contents } },
                    },
                  },
                ],
              },
            },
          };
    },
  });
}

test("a later call leaves out videos already returned or buffered", async () => {
  const f = await searchServer([
    [1, 2, 3],
    [1, 3, 4],
    [2, 5],
    [4, 1],
  ]);
  const pager = new Paginator(f.sessions);
  try {
    const first = await pager.read(search({ limit: 2 }), signal());
    const second = await pager.read(
      search({ limit: 2, cursor: first.next_cursor! }),
      signal(),
    );
    const third = await pager.read(
      search({ limit: 2, cursor: second.next_cursor! }),
      signal(),
    );
    expect([first, second, third].map(videos)).toEqual([[1, 2], [3, 4], [5]]);
    expect([first, second, third].map((page) => page.has_more)).toEqual([
      true,
      true,
      false,
    ]);
  } finally {
    f.close();
  }
});

test("one call leaves out repeats between the pages it reads", async () => {
  const f = await searchServer([
    [1, 2],
    [2, 3],
  ]);
  try {
    const all = await new Paginator(f.sessions).read(search(), signal());
    expect(videos(all)).toEqual([1, 2, 3]);
    expect(all.has_more).toBe(false);
  } finally {
    f.close();
  }
});

test("a search page of repeats still counts as an extra request", async () => {
  const f = await searchServer([[1], [1], [1], [1], [1, 2]]);
  const pager = new Paginator(f.sessions);
  try {
    const first = await pager.read(search({ limit: 2 }), signal());
    expect(videos(first)).toEqual([1]);
    expect(first.has_more).toBe(true);
    expect(f.reads).toBe(4);
    const last = await pager.read(
      search({ limit: 2, cursor: first.next_cursor! }),
      signal(),
    );
    expect(videos(last)).toEqual([2]);
    expect(last.has_more).toBe(false);
  } finally {
    f.close();
  }
});

test("a retry after a failed page still returns what the failed call had read", async () => {
  const f = await searchServer([
    [1, 2],
    [2, 3],
    [3, 4],
  ]);
  const pager = new Paginator(f.sessions);
  try {
    const first = await pager.read(search({ limit: 2 }), signal());
    const next = search({ limit: 2, cursor: first.next_cursor! });
    f.failedRead = 3;
    await expect(pager.read(next, signal())).rejects.toMatchObject({
      code: "UPSTREAM_UNAVAILABLE",
    });
    expect(f.reads).toBe(3);
    expect(videos(await pager.read(next, signal()))).toEqual([3, 4]);
  } finally {
    f.close();
  }
});

test("a search restarted by an authentication retry loses nothing", async () => {
  let refused = false;
  const f = await searchServer(
    [
      [1, 2],
      [2, 3],
    ],
    () => {
      if (!refused) f.authFailures = 1;
      refused = true;
    },
  );
  try {
    const all = await new Paginator(f.sessions).read(search(), signal());
    expect(videos(all)).toEqual([1, 2, 3]);
    expect(f.reads).toBe(4);
  } finally {
    f.close();
  }
});

test("replays and other searches do not change what a cursor returns", async () => {
  const f = await searchServer([
    [1, 2],
    [2, 3, 4],
    [4, 5],
  ]);
  const pager = new Paginator(f.sessions);
  const page = (cursor: string | null) =>
    pager.read(search({ limit: 2, ...(cursor ? { cursor } : {}) }), signal());
  try {
    const a = await page(null);
    const b = await page(null);
    const nextA = await page(a.next_cursor);
    const nextB = await page(b.next_cursor);
    expect([a, b, nextA, nextB].map(videos)).toEqual([
      [1, 2],
      [1, 2],
      [3, 4],
      [3, 4],
    ]);
    expect(videos(await page(nextA.next_cursor))).toEqual([5]);
    expect(await page(a.next_cursor)).toEqual(nextA);
    expect(videos(await page(nextA.next_cursor))).toEqual([5]);
  } finally {
    f.close();
  }
});

test("found videos without an ID are all kept", async () => {
  const f = await searchServer([
    [1, null],
    [null, 1, null],
  ]);
  try {
    const all = await new Paginator(f.sessions).read(search(), signal());
    expect(videos(all)).toEqual([1, null, null, null]);
  } finally {
    f.close();
  }
});

test("the IDs of a search count towards the byte limit until its last page", async () => {
  const f = await searchServer([Array.from({ length: 100 }, (_, i) => i), [1]]);
  const pager = new Paginator(f.sessions);
  const idBytes = 100 * videoId(0).length;
  try {
    const first = await pager.read(search({ limit: 100 }), signal());
    expect(pager.usage.bytes).toBeGreaterThan(idBytes);
    await pager.read(
      search({ limit: 100, cursor: first.next_cursor! }),
      signal(),
    );
    expect(pager.usage.bytes).toBeLessThan(idBytes);
  } finally {
    f.close();
  }
});

test("Watch Later keeps a video it holds twice", async () => {
  const f = await libraryServer({ pages: [13, 2] });
  const pager = new Paginator(f.sessions);
  const { parse } = readTools.youtube_get_watch_later;
  try {
    const first = await pager.read(parse({ limit: 13 }), signal());
    const last = await pager.read(
      parse({ limit: 13, cursor: first.next_cursor! }),
      signal(),
    );
    expect(videos(first).slice(0, 2)).toEqual([0, 1]);
    expect(videos(last)).toEqual([0, 1]);
  } finally {
    f.close();
  }
});
