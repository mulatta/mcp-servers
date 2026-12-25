import type { z } from "zod";
import type { Attempt, Jmap } from "../jmap/client.ts";

export interface Settings {
  /** The time zone in which the person lives. */
  timeZone?: string | undefined;
}

export interface ToolContext {
  jmap: Jmap;
  settings: Settings;
  signal: AbortSignal;
  /** Set for write tools; marks whether the change left this process. */
  attempt: Attempt;
}

export type Effect = "read" | "change" | "destroy" | "send";

export interface Tool<Shape extends z.ZodRawShape = z.ZodRawShape> {
  name: `pim_${string}`;
  effect: Effect;
  description: string | ((settings: Settings) => string);
  input: Shape;
  check?: (
    input: z.infer<z.ZodObject<Shape>>,
    settings: Settings,
  ) => string | undefined;
  idempotent?: boolean;
  /** For a change that writes back what it read: two at once would undo each other. */
  inTurn?: boolean;
  run: (
    input: z.infer<z.ZodObject<Shape>>,
    context: ToolContext,
  ) => Promise<Record<string, unknown>>;
}

/** Keeps each tool's input type tied to its own schema. */
export function tool<Shape extends z.ZodRawShape>(
  definition: Tool<Shape>,
): Tool {
  return definition as unknown as Tool;
}
