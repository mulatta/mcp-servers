import { spawn } from "node:child_process";
import { once } from "node:events";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../../src/index.ts", import.meta.url));

export function spawnServer(env: Record<string, string>) {
  const child = spawn(process.execPath, [entry], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return {
    child,
    exited: once(child, "close").then(([code]) => code),
    stdout: text(child.stdout),
    stderr: text(child.stderr),
  };
}
