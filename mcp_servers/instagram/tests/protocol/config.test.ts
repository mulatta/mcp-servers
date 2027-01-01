import { expect, test } from "vitest";
import { ConfigError, readWrites } from "../../src/config.ts";
import { spawnServer } from "../fixtures/spawn.ts";

for (const [value, groups] of [
  [undefined, []],
  ["", []],
  ["save", ["save"]],
  ["save, save", ["save"]],
  ["collection, save", ["collection", "save"]],
  ["all", ["collection", "save"]],
] as const)
  test(`INSTAGRAM_WRITES=${JSON.stringify(value)} enables ${JSON.stringify(groups)}`, () => {
    expect([...readWrites({ INSTAGRAM_WRITES: value })].sort()).toEqual(groups);
  });

for (const value of [
  "saves",
  "Save",
  "save,",
  ",",
  " ",
  "all,save",
  "collections",
  "none",
])
  test(`INSTAGRAM_WRITES=${JSON.stringify(value)} is refused`, () => {
    expect(() => readWrites({ INSTAGRAM_WRITES: value })).toThrow(ConfigError);
  });

test("an unknown write group exits before serving", async () => {
  const server = spawnServer({ INSTAGRAM_WRITES: "save,likes" });
  expect(await server.exited).toBe(1);
  expect(await server.stdout).toBe("");
  expect(JSON.parse(await server.stderr)).toMatchObject({
    level: "error",
    event: "config.invalid",
    code: "INVALID_WRITES",
  });
});

for (const [env, writes] of [
  [{}, []],
  [{ INSTAGRAM_WRITES: "collection" }, ["collection"]],
] as const)
  test(`server.start reports the write groups of ${JSON.stringify(env)}`, async () => {
    const server = spawnServer(env);
    server.child.stdin.end();
    expect(await server.exited).toBe(0);
    const [start] = (await server.stderr).split("\n");
    expect(JSON.parse(start ?? "")).toMatchObject({
      event: "server.start",
      writes,
    });
  });
