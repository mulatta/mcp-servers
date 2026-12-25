import { expect, test } from "vitest";
import { ConfigError, readWrites } from "../../src/config.ts";
import { spawnNode } from "../fixtures/spawn.ts";

test("writes stay off unless YOUTUBE_WRITES names groups", () => {
  expect([...readWrites({})]).toEqual([]);
  expect([...readWrites({ YOUTUBE_WRITES: "" })]).toEqual([]);
});

test("groups are enabled one by one, and all enables every group but comment", () => {
  expect([...readWrites({ YOUTUBE_WRITES: "playlist" })]).toEqual(["playlist"]);
  expect(
    [...readWrites({ YOUTUBE_WRITES: "rating, playlist" })].sort(),
  ).toEqual(["playlist", "rating"]);
  expect([...readWrites({ YOUTUBE_WRITES: "playlist,playlist" })]).toEqual([
    "playlist",
  ]);
  expect([...readWrites({ YOUTUBE_WRITES: "all" })].sort()).toEqual([
    "notification",
    "playlist",
    "rating",
    "subscription",
  ]);
});

test("comments need their own name", () => {
  expect([...readWrites({ YOUTUBE_WRITES: "comment" })]).toEqual(["comment"]);
  expect(readWrites({ YOUTUBE_WRITES: "all" }).has("comment")).toBe(false);
});

// Fail closed: a typo must not silently enable or disable a group.
for (const value of [
  "comments",
  "all,comment",
  "Playlist",
  "playlist,",
  ",",
  " ",
  "all,playlist",
  "none",
  "playlist;rating",
  "true",
  "1",
])
  test(`YOUTUBE_WRITES=${JSON.stringify(value)} is refused`, () => {
    expect(() => readWrites({ YOUTUBE_WRITES: value })).toThrow(ConfigError);
  });

function spawn(env: Record<string, string>) {
  return spawnNode([new URL("../../src/index.ts", import.meta.url).pathname], {
    env: {
      PATH: process.env.PATH ?? "",
      YOUTUBE_CDP_URL: "http://127.0.0.1:1",
      ...env,
    },
  });
}

test("an invalid YOUTUBE_WRITES exits before serving", async () => {
  const child = spawn({ YOUTUBE_WRITES: "comments" });
  const [stdout, stderr, exit] = await Promise.all([
    child.stdout,
    child.stderr,
    child.exited,
  ]);
  expect(exit).toBe(1);
  expect(stdout).toBe("");
  expect(JSON.parse(stderr)).toMatchObject({
    level: "error",
    event: "config.invalid",
    code: "INVALID_WRITES",
  });
});

test("server.start reports the enabled write groups", async () => {
  const child = spawn({ YOUTUBE_WRITES: "rating,playlist" });
  const text = await child.stderr;
  const start = JSON.parse(text.split("\n")[0]!);
  expect(start).toMatchObject({ event: "server.start" });
  expect([...start.writes].sort()).toEqual(["playlist", "rating"]);
});
