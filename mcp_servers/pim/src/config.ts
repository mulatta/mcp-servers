import type { Tool } from "./tools/define.ts";
import { tools } from "./tools/index.ts";
import { timeZone } from "./tools/local-time.ts";

export type LogLevel = "error" | "warn" | "info" | "debug";
type Env = Record<string, string | undefined>;

export function readLogLevel(env: Env = process.env): LogLevel {
  const level = env.PIM_LOG_LEVEL ?? "info";
  if (
    level === "error" ||
    level === "warn" ||
    level === "info" ||
    level === "debug"
  )
    return level;
  throw new Error("Invalid log level.");
}

export type ConfigCode =
  | "INVALID_SERVER"
  | "INVALID_ACCOUNT"
  | "INVALID_TRANSPORT"
  | "INVALID_HTTP_CONFIG"
  | "INVALID_TOOLS"
  | "INVALID_TIME_ZONE";

export class ConfigError extends Error {
  readonly code: ConfigCode;
  constructor(code: ConfigCode) {
    super("Invalid configuration.");
    this.code = code;
    this.name = "ConfigError";
  }
}

export interface ServerConfig {
  /** Origin of the Stalwart HTTP listener, without a trailing slash. */
  origin: string;
  /** Login name of the account. */
  username: string;
  /** File holding the password issued for this server. */
  passwordFile: string;
}

const loopback = new Set(["localhost", "127.0.0.1", "[::1]"]);

export function readServer(env: Env = process.env): ServerConfig {
  let url: URL;
  try {
    url = new URL(env.PIM_SERVER_URL ?? "");
  } catch {
    throw new ConfigError("INVALID_SERVER");
  }
  // Passwords must not cross the network in clear text; plain HTTP is only
  // for a listener on the same host, such as the VM test.
  const secure =
    url.protocol === "https:" ||
    (url.protocol === "http:" && loopback.has(url.hostname));
  if (
    !secure ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/"
  )
    throw new ConfigError("INVALID_SERVER");
  const username = env.PIM_USERNAME ?? "";
  const passwordFile = env.PIM_PASSWORD_FILE ?? "";
  // Basic authentication ends the login name at its first colon.
  if (!/^[^:\p{Cc}]{1,256}$/u.test(username) || !passwordFile)
    throw new ConfigError("INVALID_ACCOUNT");
  return { origin: url.origin, username, passwordFile };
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

// Only the shape is checked here; startHttp owns token and host validity.
export function readTransport(env: Env = process.env): TransportConfig {
  const kind = env.PIM_TRANSPORT ?? "stdio";
  if (kind === "stdio") return { kind };
  if (kind !== "http") throw new ConfigError("INVALID_TRANSPORT");
  const port = env.PIM_HTTP_PORT ?? "";
  const tokenFile = env.PIM_HTTP_TOKEN_FILE ?? "";
  if (!/^[1-9][0-9]{0,4}$/.test(port) || Number(port) > 65535 || !tokenFile)
    throw new ConfigError("INVALID_HTTP_CONFIG");
  return {
    kind,
    hostname: env.PIM_HTTP_HOST || "127.0.0.1",
    port: Number(port),
    tokenFile,
    allowedHosts: (env.PIM_HTTP_ALLOWED_HOSTS || "localhost,127.0.0.1")
      .split(",")
      .map((host) => host.trim()),
  };
}

export function readTools(env: Env = process.env): readonly Tool[] {
  const raw = env.PIM_TOOLS ?? "";
  if (raw === "") return tools.filter((tool) => tool.effect === "read");
  const names = raw.split(",").map((name) => name.trim());
  const allowed = tools.filter((tool) => names.includes(tool.name));
  if (allowed.length !== names.length) throw new ConfigError("INVALID_TOOLS");
  return allowed;
}

export function readTimeZone(env: Env = process.env): string | undefined {
  if (!env.PIM_TIME_ZONE) return undefined;
  const zone = timeZone.safeParse(env.PIM_TIME_ZONE);
  if (!zone.success) throw new ConfigError("INVALID_TIME_ZONE");
  return zone.data;
}
