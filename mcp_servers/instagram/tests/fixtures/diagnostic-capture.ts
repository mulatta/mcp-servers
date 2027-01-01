import { Writable } from "node:stream";
import type { LogLevel } from "../../src/config.ts";
import { Logger } from "../../src/observability/logger.ts";

export function captureDiagnostics(level: LogLevel = "debug") {
  const lines: string[] = [];
  const sink = new Writable({
    write(chunk, _encoding, done) {
      lines.push(chunk.toString());
      done();
    },
  });
  const logger = new Logger(level, sink);
  return {
    logger,
    async finish() {
      await logger.close();
      return lines.map((line) => JSON.parse(line));
    },
  };
}
