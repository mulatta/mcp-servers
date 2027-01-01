import { createServer } from "node:http";
import { WebSocketServer } from "ws";
import { listen } from "./listen.ts";

export const userAgent = "FixtureBrowser/1.0 (fixture)";

export const cookie = (
  name: string,
  value: string,
  overrides: Record<string, unknown> = {},
) => ({
  name,
  value,
  domain: ".instagram.com",
  path: "/",
  secure: true,
  httpOnly: true,
  expires: -1,
  ...overrides,
});

export async function fakeBrowser(
  options: {
    authority?: string;
    redirect?: boolean;
    noPage?: boolean;
    closeEarly?: boolean;
    malformed?: boolean;
  } = {},
) {
  let cookies: unknown[] = [];
  const methods: string[] = [];
  const cookieQueries: unknown[] = [];
  const server = createServer((request, response) => {
    if (request.url !== "/json/version") {
      response.writeHead(404).end();
      return;
    }
    if (options.redirect) {
      response.writeHead(302, { location: "http://127.0.0.1:1/" }).end();
      return;
    }
    response.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        "User-Agent": userAgent,
        webSocketDebuggerUrl: `ws://${options.authority ?? request.headers.host}/devtools/browser/fixture`,
      }),
    );
  });
  const sockets = new WebSocketServer({ server });
  sockets.on("connection", (socket) => {
    socket.on("message", (raw) => {
      const message = JSON.parse(String(raw));
      methods.push(message.method);
      if (options.closeEarly) return socket.close();
      if (options.malformed) return socket.send("not-json");
      if (message.method === "Network.getCookies")
        cookieQueries.push({
          target: message.sessionId,
          urls: message.params.urls,
        });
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
                },
                { targetId: "default", type: "page" },
              ],
        },
        "Target.attachToTarget": { sessionId: message.params.targetId },
        "Network.getCookies": { cookies },
        "Target.detachFromTarget": {},
      };
      socket.send(
        JSON.stringify({ id: message.id, result: results[message.method] }),
      );
    });
  });
  const { url, close } = await listen(server);
  return {
    url,
    methods,
    cookieQueries,
    set cookies(value: unknown[]) {
      cookies = value;
    },
    close() {
      for (const socket of sockets.clients) socket.close();
      close();
    },
  };
}
