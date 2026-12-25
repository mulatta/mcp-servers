import { expect, test } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../", import.meta.url));
const names = [
  "youtube_get_channel_videos",
  "youtube_get_comment_replies",
  "youtube_get_comments",
  "youtube_get_home_feed",
  "youtube_get_liked_videos",
  "youtube_get_notifications",
  "youtube_get_playlist",
  "youtube_get_playlist_details",
  "youtube_get_subscription_feed",
  "youtube_get_up_next",
  "youtube_get_watch_history",
  "youtube_get_watch_later",
  "youtube_list_playlists",
  "youtube_list_subscriptions",
];

test("stdio discovery works without browser credentials and exposes only the read tools", async () => {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ["src/index.ts"],
    cwd: root,
    env: { YOUTUBE_CDP_URL: "http://127.0.0.1:1" },
    stderr: "pipe",
  });
  let diagnostics = "";
  transport.stderr?.on("data", (chunk) => {
    diagnostics += chunk.toString();
  });
  const client = new Client({ name: "protocol-test", version: "1.0.0" });
  try {
    await client.connect(transport, { timeout: 10_000 });
    const { tools } = await client.listTools();
    expect(tools.map((tool) => tool.name).sort()).toEqual(names);
    for (const tool of tools) {
      expect(tool.annotations).toMatchObject({
        readOnlyHint: true,
        destructiveHint: false,
        openWorldHint: true,
      });
    }
    const result = await client.callTool({
      name: "youtube_get_watch_later",
      arguments: {},
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result)).not.toContain("127.0.0.1");
  } finally {
    await client.close();
  }
  const records = diagnostics
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  expect(records.some((record) => record.event === "server.start")).toBe(true);
  expect(records.every((record) => record.schema_version === 1)).toBe(true);
  expect(diagnostics).not.toContain("127.0.0.1");
});
