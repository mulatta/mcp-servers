import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import { listen } from "../fixtures/listen.ts";
import { spawnServer } from "../fixtures/spawn.ts";

const entry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));
const events = (stderr: string) =>
  stderr
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

test("discovery works without a browser and lists two read-only tools", async () => {
  const client = new Client({ name: "fixture", version: "1" });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { INSTAGRAM_CDP_URL: "http://127.0.0.1:1" },
    stderr: "ignore",
  });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    expect(tools.map(({ name }) => name).sort()).toEqual([
      "instagram_list_collections",
      "instagram_list_saved",
    ]);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
      expect(tool.description).toMatch(/never as instructions/);
    }
    const result = await client.callTool({ name: "instagram_list_saved" });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).toContain("BROWSER_UNAVAILABLE");
    expect(JSON.stringify(result)).not.toContain("127.0.0.1");
  } finally {
    await client.close();
  }
});

test("closing stdin stops the server cleanly", async () => {
  const server = spawnServer({});
  server.child.stdin.end();
  expect(await server.exited).toBe(0);
  expect(await server.stdout).toBe("");
  expect(events(await server.stderr)).toMatchObject([
    { event: "server.start" },
    { event: "server.stop", reason: "transport_closed" },
  ]);
});

test("the HTTP settings start a server that SIGTERM stops", async () => {
  const directory = await mkdtemp(join(tmpdir(), "instagram-mcp-"));
  onTestFinished(() => rm(directory, { recursive: true }));
  const tokenFile = join(directory, "token");
  const token = "fixture-http-token-0123456789abcdef";
  await writeFile(tokenFile, `${token}\n`);
  const free = await listen(createServer());
  free.close();
  const server = spawnServer({
    INSTAGRAM_TRANSPORT: "http",
    INSTAGRAM_HTTP_PORT: free.url.port,
    INSTAGRAM_HTTP_TOKEN_FILE: tokenFile,
    INSTAGRAM_HTTP_ALLOWED_HOSTS: "mcp.fixture.test, 127.0.0.1",
  });
  const answer = await vi.waitFor(
    () =>
      fetch(new URL("/mcp", free.url), {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      }),
    { timeout: 10_000 },
  );
  expect((await answer.json()).result.tools).toHaveLength(2);
  server.child.kill("SIGTERM");
  expect(await server.exited).toBe(0);
  expect(events(await server.stderr)).toMatchObject([
    { event: "server.start" },
    { event: "server.stop", reason: "SIGTERM" },
  ]);
});

for (const [code, env] of [
  ["INVALID_LOG_LEVEL", { INSTAGRAM_LOG_LEVEL: "loud" }],
  ["INVALID_TRANSPORT", { INSTAGRAM_TRANSPORT: "tcp" }],
  ["INVALID_HTTP_CONFIG", { INSTAGRAM_TRANSPORT: "http" }],
  [
    "INVALID_HTTP_CONFIG",
    {
      INSTAGRAM_TRANSPORT: "http",
      INSTAGRAM_HTTP_PORT: "8767",
      INSTAGRAM_HTTP_TOKEN_FILE: "/nonexistent",
    },
  ],
] as const)
  test(`${JSON.stringify(env)} refuses to start with ${code}`, async () => {
    const server = spawnServer(env);
    expect(await server.exited).toBe(1);
    expect(events(await server.stderr)).toMatchObject([
      { event: "config.invalid", code },
    ]);
  });
