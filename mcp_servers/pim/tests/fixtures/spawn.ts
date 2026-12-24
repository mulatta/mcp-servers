import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";

/** Runs a script on this Node and collects its output. */
export function spawnNode(
  args: string[],
  options: {
    env: NodeJS.ProcessEnv;
    cwd?: string;
    stdin?: "ignore" | "pipe";
  },
) {
  const { stdin = "ignore", ...rest } = options;
  const child = spawn(process.execPath, args, {
    ...rest,
    stdio: [stdin, "pipe", "pipe"],
  });
  return {
    exited: once(child, "close").then(([code]) => code as number | null),
    stdout: text(child.stdout!),
    stderr: text(child.stderr!),
    kill: (signal?: NodeJS.Signals) => child.kill(signal),
    get exitCode() {
      return child.exitCode;
    },
  };
}
