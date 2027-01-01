import { onTestFinished } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { z } from "zod";
import type { LogLevel, WriteGroup } from "../../src/config.ts";
import { createReader } from "../../src/reader.ts";
import {
  collectionsResult,
  postsResult,
  savedResult,
} from "../../src/results.ts";
import { createServer } from "../../src/server.ts";
import { createSessions } from "../../src/sessions.ts";
import { createWriter, type WriteTiming } from "../../src/writer.ts";
import { cookie, fakeBrowser } from "./cdp.ts";
import { captureDiagnostics } from "./diagnostic-capture.ts";
import { fakeInstagram, type Account } from "./instagram.ts";

export const owner: Account = {
  id: "5550001",
  session: "fixture-session-secret",
  csrf: "fixture-csrf-secret",
  token: "fixture-dtsg-secret:1:2",
};
export const other: Account = {
  id: "5550002",
  session: "other-session-secret",
  csrf: "other-csrf-secret",
  token: "other-dtsg-secret:1:2",
};

export const cookiesOf = (account: Account) => [
  cookie("sessionid", account.session),
  cookie("ds_user_id", account.id),
  cookie("csrftoken", account.csrf),
];

const toolResult = z.object({
  isError: z.boolean().optional(),
  structuredContent: z.unknown().optional(),
  content: z.tuple([z.object({ text: z.string() })]),
});

export async function connect(
  options: {
    browser?: Parameters<typeof fakeBrowser>[0];
    timeoutMs?: number;
    level?: LogLevel;
    writes?: WriteGroup[];
    timing?: Partial<WriteTiming>;
  } = {},
) {
  const browser = await fakeBrowser(options.browser);
  const instagram = await fakeInstagram();
  const diagnostics = captureDiagnostics(options.level);
  const sessions = createSessions({
    cdpUrl: browser.url,
    origin: instagram.url,
  });
  const reader = createReader(sessions);
  const writes = {
    groups: new Set(options.writes),
    writer: createWriter(sessions, {
      spacingMs: 0,
      sendMs: 5_000,
      windowMs: 5_000,
      ...options.timing,
    }),
  };
  const server = createServer(reader, {
    logger: diagnostics.logger,
    timeoutMs: options.timeoutMs,
    writes,
  });
  const client = new Client({ name: "fixture", version: "1" });
  const [left, right] = InMemoryTransport.createLinkedPair();
  await server.connect(right);
  await client.connect(left);
  onTestFinished(async () => {
    await client.close();
    browser.close();
    instagram.close();
  });
  const signIn = (account: Account) => {
    instagram.account = account;
    browser.cookies = cookiesOf(account);
  };
  signIn(owner);

  const call = async (name: string, args: Record<string, unknown> = {}) =>
    toolResult.parse(await client.callTool({ name, arguments: args }));
  const succeed = async (name: string, args?: Record<string, unknown>) => {
    const result = await call(name, args);
    if (result.isError) throw new Error(result.content[0].text);
    return result.structuredContent;
  };
  return {
    browser,
    instagram,
    diagnostics,
    reader,
    writes,
    client,
    signIn,
    call,
    listCollections: async () =>
      collectionsResult.parse(await succeed("instagram_list_collections")),
    listSaved: async (args?: Record<string, unknown>) =>
      savedResult.parse(await succeed("instagram_list_saved", args)),
    succeed,
    writePosts: async (name: string, args: Record<string, unknown>) =>
      postsResult.parse(await succeed(name, args)),
    async errorCode(name: string, args?: Record<string, unknown>) {
      const result = await call(name, args);
      if (!result.isError) throw new Error("The call succeeded.");
      return z
        .object({ code: z.string() })
        .parse(JSON.parse(result.content[0].text)).code;
    },
  };
}
