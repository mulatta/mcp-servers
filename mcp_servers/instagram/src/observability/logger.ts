import { z } from "zod";
import type { Writable } from "node:stream";
import { BoundedWriter } from "./writer.ts";
import { writeGroups, type LogLevel } from "../config.ts";
import { isErrorCode, type ErrorCode } from "../errors.ts";
import { toolNames } from "../tools.ts";

export class CorrelationId {
  readonly value = crypto.randomUUID();
  constructor() {
    Object.freeze(this);
  }
}

const id = z.instanceof(CorrelationId).transform((value) => value.value);
const duration = z.number().finite().nonnegative();
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const code = z.custom<ErrorCode>(isErrorCode);
const stage = z.enum([
  "auth.wait",
  "auth.refresh",
  "cdp.connect",
  "cdp.cookies",
  "auth.identity",
  "upstream.request",
]);
export type Stage = z.infer<typeof stage>;
const authCache = z.enum(["hit", "miss", "shared", "mixed"]);
const outcome = z.enum(["ok", "error", "timeout", "cancelled"]);
const reference = z.object({
  stage,
  stage_id: id,
  refresh_id: id.optional(),
});
const scope = {
  request_id: id.optional(),
  refresh_id: id.optional(),
  stage_id: id,
  parent_stage_id: id.optional(),
  stage,
};
const request = {
  event: z.literal("request.end"),
  request_id: id,
  tool: z.enum(toolNames),
  duration_ms: duration,
  auth_cache: authCache.optional(),
};
const eventSchema = z.union([
  z.object({
    event: z.literal("server.start"),
    writes: z.array(z.enum(writeGroups)),
  }),
  z.object({
    event: z.literal("server.stop"),
    reason: z.enum(["SIGINT", "SIGTERM", "transport_closed"]),
  }),
  z.object({
    event: z.literal("server.fatal"),
    code: z.literal("PROCESS_FAILURE"),
  }),
  z.object({
    event: z.literal("config.invalid"),
    code: z.enum([
      "INVALID_LOG_LEVEL",
      "INVALID_TRANSPORT",
      "INVALID_HTTP_CONFIG",
      "INVALID_WRITES",
    ]),
  }),
  z.object({
    event: z.literal("http.rejected"),
    status: z.union([
      z.literal(401),
      z.literal(403),
      z.literal(404),
      z.literal(405),
    ]),
  }),
  z.object({ event: z.literal("logs.dropped"), count: count.positive() }),
  z.object({ event: z.literal("stage.start"), ...scope }),
  z.object({
    event: z.literal("stage.end"),
    ...scope,
    auth_cache: authCache.optional(),
    outcome,
    duration_ms: duration,
    code: code.optional(),
  }),
  z.object({
    ...request,
    outcome: z.literal("ok"),
    returned_count: count.optional(),
    stopped_by: code.optional(),
  }),
  z.object({
    ...request,
    outcome: z.enum(["error", "timeout", "cancelled"]),
    code,
    active_stages: z.array(reference).max(16).optional(),
  }),
]);
export type StageReference = {
  stage: Stage;
  stage_id: CorrelationId;
  refresh_id?: CorrelationId | undefined;
};

function severity(data: {
  event: string;
  outcome?: string | undefined;
  stopped_by?: ErrorCode | undefined;
}): LogLevel {
  return data.event === "server.fatal" || data.event === "config.invalid"
    ? "error"
    : data.event === "logs.dropped" ||
        data.event === "http.rejected" ||
        (data.event === "request.end" &&
          (data.outcome !== "ok" || data.stopped_by !== undefined))
      ? "warn"
      : data.event === "stage.start" || data.event === "stage.end"
        ? "debug"
        : "info";
}
export type LogEvent = z.input<typeof eventSchema>;
const priority = { error: 0, warn: 1, info: 2, debug: 3 };

export class Logger {
  private writer: BoundedWriter;
  private level: LogLevel;
  constructor(level: LogLevel, sink: Writable = process.stderr) {
    this.level = level;

    this.writer = new BoundedWriter(sink, (count) =>
      serialize({ event: "logs.dropped", count }, level),
    );
  }

  emit(event: LogEvent) {
    const line = serialize(event, this.level);
    if (line !== undefined) this.writer.write(line);
  }
  close() {
    return this.writer.close();
  }
}

export function serialize(
  event: LogEvent,
  threshold: LogLevel,
  timestamp = new Date(),
): string | undefined {
  try {
    const parsed = eventSchema.safeParse(event);
    if (!parsed.success) return;
    const data = parsed.data;
    const level = severity(data);
    if (priority[level] > priority[threshold]) return;
    return (
      JSON.stringify({
        schema_version: 1,
        timestamp: timestamp.toISOString(),
        level,
        ...data,
      }) + "\n"
    );
  } catch {
    return;
  }
}
