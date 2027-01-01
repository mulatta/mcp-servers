import { createHash, timingSafeEqual } from "node:crypto";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { ConfigError } from "./config.ts";
import type { Reader } from "./reader.ts";
import { createServer, type Writes } from "./server.ts";
import type { Logger } from "./observability/logger.ts";
import { serve } from "./serve.ts";

const endpoint = "/mcp";
const tokenPattern = /^[\x21-\x7e]{32,}$/;
const hostPattern = /^[A-Za-z0-9.:[\]-]+$/;

interface HttpOptions {
  hostname: string;
  port: number;
  token: string;
  allowedHosts: string[];
  logger?: Logger | undefined;
  writes?: Writes | undefined;
}

export function validToken(token: string) {
  return tokenPattern.test(token);
}

function hostnameOf(header: string | null): string | undefined {
  if (!header || !hostPattern.test(header)) return;
  try {
    return new URL(`http://${header}`).hostname;
  } catch {
    return;
  }
}

const digest = (value: string) => createHash("sha256").update(value).digest();

const rejection = (status: 401 | 403 | 404 | 405) =>
  new Response(null, {
    status,
    headers: {
      ...(status === 401 && {
        "www-authenticate": 'Bearer realm="instagram-mcp"',
      }),
      ...(status === 405 && { allow: "POST" }),
    },
  });

export async function startHttp(reader: Reader, options: HttpOptions) {
  if (!validToken(options.token)) throw new ConfigError("INVALID_HTTP_CONFIG");
  const parsed = options.allowedHosts.map(hostnameOf);
  if (!parsed.length || parsed.some((host) => !host))
    throw new ConfigError("INVALID_HTTP_CONFIG");
  const allowed = new Set(parsed);
  const expected = digest(options.token);
  const authorized = (header: string | null) => {
    const presented = header && /^Bearer ([\x21-\x7e]+)$/.exec(header)?.[1];
    return !!presented && timingSafeEqual(digest(presented), expected);
  };
  const reject = (status: 401 | 403 | 404 | 405) => {
    options.logger?.emit({ event: "http.rejected", status });
    return rejection(status);
  };

  const answer = async (request: Request): Promise<Response> => {
    if (!allowed.has(hostnameOf(request.headers.get("host"))))
      return reject(403);
    if (!authorized(request.headers.get("authorization"))) return reject(401);
    if (new URL(request.url).pathname !== endpoint) return reject(404);
    if (request.method !== "POST") return reject(405);
    const transport = new WebStandardStreamableHTTPServerTransport({
      enableJsonResponse: true,
    });
    const mcp = createServer(reader, {
      logger: options.logger,
      writes: options.writes,
    });
    await mcp.connect(transport);
    // The SDK transport ignores request.signal; closing the server aborts its handlers.
    const disconnect = () => void mcp.close();
    request.signal.addEventListener("abort", disconnect, { once: true });
    try {
      return await transport.handleRequest(request);
    } finally {
      request.signal.removeEventListener("abort", disconnect);
      await mcp.close();
    }
  };

  const server = await serve({
    hostname: options.hostname,
    port: options.port,
    // Some clients never close half-closed keep-alive sockets, which exhausts a relay in front.
    async fetch(request) {
      const response = await answer(request);
      const headers = new Headers(response.headers);
      headers.set("connection", "close");
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    },
  });
  const host = options.hostname.includes(":")
    ? `[${options.hostname}]`
    : options.hostname;
  return {
    url: new URL(`http://${host}:${server.port}${endpoint}`),
    async stop() {
      await server.stop();
    },
  };
}
