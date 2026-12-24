import { setTimeout as sleep } from "node:timers/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer } from "ws";

export const cookie = (overrides: Record<string, unknown> = {}) => ({
  name: "SAPISID",
  value: "fixture-secret",
  domain: ".youtube.com",
  path: "/",
  secure: true,
  httpOnly: true,
  expires: -1,
  ...overrides,
});

export async function cdpFixture(
  options: {
    cookies?: unknown[];
    authority?: string;
    redirect?: boolean;
    noPage?: boolean;
    stall?: boolean;
    delayMs?: number;
    closeEarly?: boolean;
    malformed?: boolean;
  } = {},
) {
  const commands: {
    method: string;
    params?: Record<string, unknown>;
    sessionId?: string;
  }[] = [];
  let discoveries = 0;
  let forbidden = false;
  const server = createServer((request, response) => {
    if (request.url !== "/json/version") {
      response.writeHead(404).end();
      return;
    }
    discoveries++;
    if (options.redirect) {
      response.writeHead(302, { location: "http://127.0.0.1:1/secret" }).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        webSocketDebuggerUrl: `ws://${options.authority ?? request.headers.host}/devtools/browser/fixture-secret`,
      }),
    );
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (ws) => {
    ws.on("message", async (raw) => {
      const msg = JSON.parse(String(raw));
      commands.push(msg);
      if (options.closeEarly) return ws.close();
      if (options.stall) return;
      if (options.delayMs) await sleep(options.delayMs);
      if (ws.readyState !== 1) return;
      const results: Record<string, unknown> = {
        "Target.getBrowserContexts": { browserContextIds: ["incognito"] },
        "Target.getTargets": {
          targetInfos: options.noPage
            ? []
            : [
                {
                  targetId: "private",
                  type: "page",
                  browserContextId: "incognito",
                  url: "https://www.youtube.com/",
                },
                {
                  targetId: "default",
                  type: "page",
                  url: "https://www.youtube.com/",
                },
              ],
        },
        "Target.attachToTarget": { sessionId: "session" },
        "Network.getCookies": { cookies: options.cookies ?? [cookie()] },
        "Target.detachFromTarget": {},
      };
      if (!(msg.method in results)) forbidden = true;
      ws.send(
        options.malformed
          ? "not-json"
          : JSON.stringify({ id: msg.id, result: results[msg.method] }),
      );
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    commands,
    get connections() {
      return sockets.clients.size;
    },
    get discoveries() {
      return discoveries;
    },
    get forbidden() {
      return forbidden;
    },
    close() {
      for (const ws of sockets.clients) ws.close();
      server.close();
      server.closeAllConnections();
    },
  };
}
