import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { withDeadline } from "./deadline.ts";
import { errorResult, safeError, SafeError, stoppedWrite } from "./errors.ts";
import type { Attempt, Jmap } from "./jmap/client.ts";
import type { Logger } from "./observability/logger.ts";
import type { Settings, Tool } from "./tools/define.ts";

// Hermes forwards only tool descriptions and error messages to its model, so
// every caveat a caller needs is in the descriptions; instructions repeat the
// rules for clients that read them.
export const instructions = [
  "This server reads, and when enabled changes, one Stalwart mail account: mail, calendars, tasks and contacts.",
  "Use IDs from read results; IDs are opaque.",
  "A write that may have run is never repeated. WRITE_OUTCOME_UNKNOWN means the change may have happened: read the target before trying again, because repeating a create or send can duplicate it.",
  "Tags are Bulwark webmail labels, shown by their ID only.",
].join(" ");

// Claude Code refuses an HTTP response of more than 16 MiB. The rest is for the JSON around the result.
const mostResultBytes = 16 * 1024 * 1024 - 4096;

/** The result as an answer, which holds it twice: as an object and as text. */
function answerWith(result: Record<string, unknown>, refusable: boolean) {
  const text = JSON.stringify(result);
  const size =
    Buffer.byteLength(text) + Buffer.byteLength(JSON.stringify(text));
  if (refusable && size > mostResultBytes)
    throw new SafeError("RESULT_TOO_LARGE", { size, limit: mostResultBytes });
  return {
    structuredContent: result,
    content: [{ type: "text" as const, text }],
  };
}

export interface ServerOptions extends Settings {
  tools: readonly Tool[];
  timeoutMs?: number | undefined;
  logger?: Logger | undefined;
}

export function createServer(jmap: Jmap, options: ServerOptions) {
  const server = new McpServer(
    { name: "pim-mcp", version: "0.0.0" },
    { instructions },
  );
  const settings: Settings = { timeZone: options.timeZone };
  for (const definition of options.tools) {
    const write = definition.effect !== "read";
    const { check, description } = definition;
    const schema = z.strictObject(definition.input);
    server.registerTool(
      definition.name,
      {
        description:
          typeof description === "string" ? description : description(settings),
        inputSchema: check
          ? schema.superRefine((input, context) => {
              const message = check(input, settings);
              if (message) context.addIssue({ code: "custom", message });
            })
          : schema,
        annotations: {
          readOnlyHint: !write,
          destructiveHint: definition.effect === "destroy",
          idempotentHint: !write || definition.idempotent === true,
          openWorldHint: true,
        },
      },
      async (input: Record<string, unknown>, extra) => {
        const attempt: Attempt = { dispatched: false };
        const started = performance.now();
        try {
          const result = await withDeadline(
            extra.signal,
            options.timeoutMs ?? 30_000,
            (signal) => {
              const run = () =>
                definition.run(input, { jmap, settings, signal, attempt });
              return definition.inTurn ? jmap.inTurn(run) : run();
            },
          ).catch((error: unknown) => {
            if (attempt.result) return attempt.result;
            // A write that left the process and then timed out or was
            // cancelled may still have been applied.
            const interrupted =
              !(error instanceof SafeError) ||
              error.code === "TIMEOUT" ||
              error.code === "UPSTREAM_CHANGED" ||
              error.code === "UPSTREAM_UNAVAILABLE";
            throw write && interrupted
              ? stoppedWrite(error, attempt.details, attempt.dispatched)
              : error;
          });
          const answer = answerWith(result, !write);
          options.logger?.emit({
            event: "request.end",
            tool: definition.name,
            outcome: "ok",
            ...(Array.isArray(result.items)
              ? { returned_count: result.items.length }
              : {}),
            duration_ms: performance.now() - started,
          });
          return answer;
        } catch (error) {
          const { code } = safeError(error);
          options.logger?.emit({
            event: "request.end",
            tool: definition.name,
            outcome: extra.signal.aborted
              ? "cancelled"
              : code === "TIMEOUT"
                ? "timeout"
                : "error",
            code,
            duration_ms: performance.now() - started,
          });
          return errorResult(error);
        }
      },
    );
  }
  return server;
}
