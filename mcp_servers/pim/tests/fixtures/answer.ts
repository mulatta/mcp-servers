import type { MethodCall } from "./stalwart.ts";

type Args = Record<string, unknown>;

/** A JMAP handler answering each method with fixed arguments, or with those made from the call. */
export const answer =
  (byMethod: Record<string, Args | ((args: Args) => Args)>) =>
  (calls: MethodCall[]) =>
    calls.map(([name, args, id]): MethodCall => {
      const found = byMethod[name] ?? {};
      return [name, typeof found === "function" ? found(args) : found, id];
    });
