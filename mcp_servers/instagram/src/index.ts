import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createServer } from "./server.ts";
import { createReader } from "./reader.ts";
import { createSessions } from "./sessions.ts";
import { createWriter } from "./writer.ts";
import { readFile } from "node:fs/promises";
import {
  ConfigError,
  readLogLevel,
  readTransport,
  readWrites,
  type TransportConfig,
  type WriteGroup,
} from "./config.ts";
import { startHttp, validToken } from "./http.ts";
import { Logger } from "./observability/logger.ts";

async function readToken(path: string) {
  let token;
  try {
    token = (await readFile(path, "utf8")).replace(/\n$/, "");
  } catch {
    throw new ConfigError("INVALID_HTTP_CONFIG");
  }
  if (!validToken(token)) throw new ConfigError("INVALID_HTTP_CONFIG");
  return token;
}

async function start() {
  let logger: Logger | undefined;
  let failing = false;
  const fatal = () => {
    if (failing) return;
    failing = true;
    logger ??= new Logger("error");
    logger.emit({ event: "server.fatal", code: "PROCESS_FAILURE" });
    void logger.close().then(() => process.exit(1));
  };
  process.on("uncaughtException", fatal);
  process.on("unhandledRejection", fatal);
  try {
    let level;
    try {
      level = readLogLevel();
    } catch {
      logger = new Logger("error");
      logger.emit({ event: "config.invalid", code: "INVALID_LOG_LEVEL" });
      await logger.close();
      process.exit(1);
    }
    const diagnostics = new Logger(level);
    logger = diagnostics;
    const refuse = async (error: unknown): Promise<never> => {
      if (!(error instanceof ConfigError)) throw error;
      diagnostics.emit({ event: "config.invalid", code: error.code });
      await diagnostics.close();
      process.exit(1);
    };
    let transport: TransportConfig;
    let token = "";
    let groups: ReadonlySet<WriteGroup>;
    try {
      transport = readTransport();
      groups = readWrites();
      if (transport.kind === "http")
        token = await readToken(transport.tokenFile);
    } catch (error) {
      return refuse(error);
    }
    const sessions = createSessions();
    const reader = createReader(sessions);
    const writes = { groups, writer: createWriter(sessions) };
    const started = () =>
      diagnostics.emit({ event: "server.start", writes: [...groups] });
    let closing = false;
    let close = async () => {};
    const stop = async (reason: "SIGINT" | "SIGTERM" | "transport_closed") => {
      if (closing || failing) return;
      closing = true;
      try {
        await close();
        diagnostics.emit({ event: "server.stop", reason });
        await diagnostics.close();
        process.exit(0);
      } catch {
        fatal();
      }
    };
    for (const event of ["SIGINT", "SIGTERM"] as const)
      process.on(event, () => {
        void stop(event);
      });
    if (transport.kind === "http") {
      const http = await startHttp(reader, {
        ...transport,
        token,
        logger: diagnostics,
        writes,
      }).catch(refuse);
      close = () => http.stop();
      started();
      return;
    }
    const server = createServer(reader, { logger: diagnostics, writes });
    close = () => server.close();
    server.server.onclose = () => {
      void stop("transport_closed");
    };
    // The SDK's stdio transport does not turn the end of stdin into onclose.
    process.stdin.once("end", () => {
      void stop("transport_closed");
    });
    await server.connect(new StdioServerTransport());
    started();
  } catch {
    fatal();
  }
}

if (import.meta.main) await start();
