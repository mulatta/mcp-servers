import { z } from "zod";
import { SafeError } from "./errors.ts";

export type LogLevel = "error" | "warn" | "info" | "debug";

export function readLogLevel(
  env: Record<string, string | undefined> = process.env,
): LogLevel {
  const level = env.INSTAGRAM_LOG_LEVEL ?? "info";
  if (
    level === "error" ||
    level === "warn" ||
    level === "info" ||
    level === "debug"
  )
    return level;
  throw new Error("Invalid log level.");
}

export function readCdpUrl(
  env: Record<string, string | undefined> = process.env,
): URL {
  try {
    const url = new URL(env.INSTAGRAM_CDP_URL ?? "http://127.0.0.1:9222");
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.pathname !== "/"
    )
      throw new Error();
    return url;
  } catch {
    throw new SafeError("BROWSER_UNAVAILABLE");
  }
}

export type ConfigCode =
  "INVALID_TRANSPORT" | "INVALID_HTTP_CONFIG" | "INVALID_WRITES";

export class ConfigError extends Error {
  readonly code: ConfigCode;
  constructor(code: ConfigCode) {
    super("Invalid configuration.");
    this.code = code;
    this.name = "ConfigError";
  }
}

export type TransportConfig =
  | { kind: "stdio" }
  | {
      kind: "http";
      hostname: string;
      port: number;
      tokenFile: string;
      allowedHosts: string[];
    };

export function readTransport(
  env: Record<string, string | undefined> = process.env,
): TransportConfig {
  const kind = env.INSTAGRAM_TRANSPORT ?? "stdio";
  if (kind === "stdio") return { kind };
  if (kind !== "http") throw new ConfigError("INVALID_TRANSPORT");
  const port = env.INSTAGRAM_HTTP_PORT ?? "";
  const tokenFile = env.INSTAGRAM_HTTP_TOKEN_FILE ?? "";
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 || !tokenFile)
    throw new ConfigError("INVALID_HTTP_CONFIG");
  return {
    kind,
    hostname: env.INSTAGRAM_HTTP_HOST || "127.0.0.1",
    port: Number(port),
    tokenFile,
    allowedHosts: (env.INSTAGRAM_HTTP_ALLOWED_HOSTS || "localhost,127.0.0.1")
      .split(",")
      .map((host) => host.trim()),
  };
}

export const writeGroups = ["save", "collection"] as const;
export type WriteGroup = (typeof writeGroups)[number];

export function readWrites(
  env: Record<string, string | undefined> = process.env,
): ReadonlySet<WriteGroup> {
  const value = env.INSTAGRAM_WRITES ?? "";
  if (value === "") return new Set();
  if (value === "all") return new Set(writeGroups);
  const groups = z
    .array(z.enum(writeGroups))
    .safeParse(value.split(",").map((token) => token.trim()));
  if (!groups.success) throw new ConfigError("INVALID_WRITES");
  return new Set(groups.data);
}
