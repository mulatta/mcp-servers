import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { withDeadline } from "../deadline.ts";
import { SafeError, type ErrorCode, type WriteDetails } from "../errors.ts";
import type { Password } from "../auth/password.ts";
import type { Logger } from "../observability/logger.ts";

export const using = {
  core: "urn:ietf:params:jmap:core",
  mail: "urn:ietf:params:jmap:mail",
  submission: "urn:ietf:params:jmap:submission",
  vacation: "urn:ietf:params:jmap:vacationresponse",
  sieve: "urn:ietf:params:jmap:sieve",
  calendars: "urn:ietf:params:jmap:calendars",
  contacts: "urn:ietf:params:jmap:contacts",
  blob: "urn:ietf:params:jmap:blob",
} as const;
export type Capability = Exclude<keyof typeof using, "core">;

export interface Attempt {
  dispatched: boolean;
  details?: WriteDetails;
  /** What the call returns when a deadline stops the steps after its effect. */
  result?: Record<string, unknown>;
}

export type Args = Record<string, unknown>;
export type Call = [method: string, args: Args];
export type Answer = { args: Args } | { error: SafeError };

export function argsOf(answer: Answer | undefined): Args {
  if (!answer) throw new SafeError("WRITE_OUTCOME_UNKNOWN");
  if ("error" in answer) throw answer.error;
  return answer.args;
}

const sessionSchema = z.object({
  apiUrl: z.string(),
  capabilities: z.object({
    [using.core]: z.object({ maxObjectsInGet: z.number().int().positive() }),
  }),
  primaryAccounts: z.record(z.string(), z.string()),
  username: z.string(),
  state: z.string().optional(),
});
const responseSchema = z.object({
  methodResponses: z.array(
    z.tuple([z.string(), z.record(z.string(), z.unknown()), z.string()]),
  ),
  sessionState: z.string().optional(),
});

// RFC 8620 method-level errors. A method error means that call changed
// nothing, except serverFail, whose effect is not specified.
const methodErrors: Record<string, ErrorCode> = {
  invalidArguments: "INVALID_REQUEST",
  invalidResultReference: "UPSTREAM_CHANGED",
  unknownMethod: "UPSTREAM_CHANGED",
  unsupportedFilter: "INVALID_REQUEST",
  unsupportedSort: "INVALID_REQUEST",
  requestTooLarge: "INVALID_REQUEST",
  tooManyChanges: "INVALID_REQUEST",
  fromAccountNotFound: "NOT_FOUND",
  accountNotFound: "UPSTREAM_CHANGED",
  accountNotSupportedByMethod: "UPSTREAM_CHANGED",
  accountReadOnly: "WRITE_REJECTED",
  forbidden: "WRITE_REJECTED",
  stateMismatch: "STATE_CHANGED",
  anchorNotFound: "CURSOR_INVALID",
  cannotCalculateChanges: "CURSOR_INVALID",
  serverFail: "UPSTREAM_UNAVAILABLE",
  serverUnavailable: "UPSTREAM_UNAVAILABLE",
  serverPartialFail: "UPSTREAM_UNAVAILABLE",
};

const overLimit = z.object({
  type: z.literal("urn:ietf:params:jmap:error:limit"),
  limit: z.string(),
});
// Stalwart refuses a request above one of its limits before any method runs.
async function limitOf(response: Response) {
  if (response.status !== 400) return undefined;
  const problem = await response
    .clone()
    .json()
    .catch(() => undefined);
  return overLimit.safeParse(problem).data?.limit;
}

interface Session {
  apiUrl: string;
  accountId: string;
  username: string;
  maxObjectsInGet: number;
}

/**
 * JMAP and CalDAV over HTTP for the signed-in account. The password goes only to the
 * configured origin: a session naming an API elsewhere is refused.
 */
export class Jmap {
  private session: Promise<Session> | undefined;
  /** State of the cached session; a response naming another drops the cache. */
  private sessionState: string | undefined;
  private fetch: typeof fetch;
  private logger: Logger | undefined;
  private sessionTimeoutMs: number;
  private lastChange: Promise<unknown> = Promise.resolve();

  private config: { origin: string };
  private credentials: Password;
  constructor(
    config: { origin: string },
    credentials: Password,
    options: {
      fetch?: typeof fetch;
      logger?: Logger | undefined;
      sessionTimeoutMs?: number;
    } = {},
  ) {
    this.config = config;
    this.credentials = credentials;

    this.fetch = options.fetch ?? fetch;
    this.logger = options.logger;
    this.sessionTimeoutMs = options.sessionTimeoutMs ?? 30_000;
  }

  /** The signed-in account's login name, for checks that pin an account. */
  async username(signal: AbortSignal) {
    return (await this.currentSession(signal)).username;
  }

  async maxObjectsInGet(signal: AbortSignal) {
    return (await this.currentSession(signal)).maxObjectsInGet;
  }

  /** Makes a change after all those that were asked for before it have ended. */
  inTurn<T>(change: () => Promise<T>): Promise<T> {
    const turn = this.lastChange.then(change);
    this.lastChange = turn.catch(() => {});
    return turn;
  }

  /**
   * Sends calls in one request and returns each call's arguments, in call
   * order. Call IDs are c0, c1, ... so later calls can reference earlier
   * results. With `attempt`, the request is a write: it is never sent twice.
   */
  async call(
    capabilities: Capability[],
    calls: Call[],
    signal: AbortSignal,
    options: { attempt?: Attempt } = {},
  ): Promise<Args[]> {
    const answers = await this.answers(capabilities, calls, signal, options);
    // Stalwart runs the other calls of a request when one of them fails.
    const refused = answers.some(([first]) => first && "error" in first);
    const wrote = answers.some(
      ([first], index) =>
        calls[index]![0].endsWith("/set") && first && "args" in first,
    );
    if (options.attempt && refused && wrote)
      throw new SafeError("WRITE_OUTCOME_UNKNOWN");
    return answers.map(([first]) => {
      if (!first) throw this.failed(calls, options.attempt, "UPSTREAM_CHANGED");
      return argsOf(first);
    });
  }

  // onSuccessUpdateEmail answers a second time under the same call ID (RFC 8621 7.5).
  async answers(
    capabilities: Capability[],
    calls: Call[],
    signal: AbortSignal,
    options: { attempt?: Attempt } = {},
  ): Promise<Answer[][]> {
    const write = options.attempt;
    const authorization = this.credentials.authorization();
    const session = await this.currentSession(signal);
    const body = JSON.stringify({
      using: [using.core, ...capabilities.map((name) => using[name])],
      methodCalls: calls.map(([method, args], index) => [
        method,
        { accountId: session.accountId, ...args },
        `c${index}`,
      ]),
    });
    const send = async () => {
      if (write) write.dispatched = true;
      try {
        return await this.fetch(session.apiUrl, {
          method: "POST",
          headers: { authorization, "content-type": "application/json" },
          body,
          redirect: "error",
          signal,
        });
      } catch {
        throw this.failed(calls, write, "UPSTREAM_UNAVAILABLE");
      }
    };
    let response = await send();
    let limit = await limitOf(response);
    while (limit === "maxConcurrentRequests") {
      if (write) write.dispatched = false;
      await sleep(200, undefined, { signal }).catch(() => {
        throw new SafeError("UPSTREAM_UNAVAILABLE");
      });
      response = await send();
      limit = await limitOf(response);
    }
    if (write && limit === "maxSizeRequest") {
      write.dispatched = false;
      this.record(calls, write, false, response.status);
      throw new SafeError("WRITE_REJECTED", { size: Buffer.byteLength(body) });
    }
    // Stalwart checks credentials before running any method.
    if (response.status === 401) {
      if (write) write.dispatched = false;
      this.session = undefined;
      this.credentials.reject();
      throw new SafeError("AUTH_REQUIRED");
    }
    if (response.status === 429) {
      this.record(calls, write, false, response.status);
      throw new SafeError("RATE_LIMITED");
    }
    // Request-level problems (RFC 8620 3.6.1) are refused before any method runs.
    if (response.status === 400 && !write)
      throw new SafeError("UPSTREAM_CHANGED");
    if (!response.ok)
      throw this.failed(calls, write, "UPSTREAM_UNAVAILABLE", response.status);
    const parsed = responseSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    if (!parsed.success)
      throw this.failed(calls, write, "UPSTREAM_CHANGED", response.status);
    this.record(calls, write, true, response.status);
    if (
      parsed.data.sessionState &&
      parsed.data.sessionState !== this.sessionState
    )
      this.session = undefined;
    return calls.map((_call, index) =>
      parsed.data.methodResponses
        .filter(([, , id]) => id === `c${index}`)
        .map(([name, args]) => this.answer(name, args, write)),
    );
  }

  /** One CalDAV request with the same password. It never leaves the origin. */
  async dav(
    method: "PROPFIND" | "REPORT" | "GET" | "PUT",
    path: string,
    signal: AbortSignal,
    request: { headers?: Record<string, string>; body?: string } = {},
  ) {
    const url = new URL(path, this.config.origin);
    if (url.origin !== this.config.origin)
      throw new SafeError("UPSTREAM_CHANGED");
    const record = (confirmed: boolean, status?: number) => {
      if (method === "PUT") this.recordWrite(["CalDAV/put"], confirmed, status);
    };
    const response = await this.fetch(url, {
      ...request,
      method,
      headers: {
        ...request.headers,
        authorization: this.credentials.authorization(),
      },
      redirect: "error",
      signal,
    }).catch(() => {
      record(false);
      throw new SafeError("UPSTREAM_UNAVAILABLE");
    });
    if (response.status === 401) {
      this.credentials.reject();
      throw new SafeError("AUTH_REQUIRED");
    }
    record(response.ok, response.status);
    const text = await response.text().catch(() => {
      throw new SafeError("UPSTREAM_UNAVAILABLE");
    });
    return {
      ok: response.ok,
      etag: response.headers.get("etag"),
      text,
    };
  }

  private answer(name: string, args: Args, write?: Attempt): Answer {
    if (name !== "error") return { args };
    const type = typeof args.type === "string" ? args.type : "";
    if (type === "serverFail" && write)
      return { error: new SafeError("WRITE_OUTCOME_UNKNOWN") };
    return { error: new SafeError(methodErrors[type] ?? "UPSTREAM_CHANGED") };
  }

  private failed(
    calls: Call[],
    write: Attempt | undefined,
    code: ErrorCode,
    status?: number,
  ) {
    if (!write) return new SafeError(code);
    this.record(calls, write, false, status);
    return new SafeError(write.dispatched ? "WRITE_OUTCOME_UNKNOWN" : code);
  }

  private record(
    calls: Call[],
    write: Attempt | undefined,
    confirmed: boolean,
    status?: number,
  ) {
    if (!write) return;
    this.recordWrite(
      calls.map(([method]) => method),
      confirmed,
      status,
    );
  }

  private recordWrite(methods: string[], confirmed: boolean, status?: number) {
    this.logger?.emit({
      event: "upstream.write",
      methods,
      confirmed,
      ...(status === undefined ? {} : { http_status: status }),
    });
  }

  private async currentSession(signal: AbortSignal): Promise<Session> {
    this.session ??= withDeadline(
      new AbortController().signal,
      this.sessionTimeoutMs,
      (shared) => this.fetchSession(shared),
    ).catch((error) => {
      this.session = undefined;
      throw error;
    });
    const session = await this.session;
    if (signal.aborted) throw new SafeError("UPSTREAM_UNAVAILABLE");
    return session;
  }

  private async fetchSession(signal: AbortSignal): Promise<Session> {
    const response = await this.fetch(`${this.config.origin}/jmap/session`, {
      headers: { authorization: this.credentials.authorization() },
      redirect: "error",
      signal,
    }).catch(() => {
      throw new SafeError("UPSTREAM_UNAVAILABLE");
    });
    if (response.status === 401) {
      this.credentials.reject();
      throw new SafeError("AUTH_REQUIRED");
    }
    if (response.status === 429) throw new SafeError("RATE_LIMITED");
    if (!response.ok) throw new SafeError("UPSTREAM_UNAVAILABLE");
    const parsed = sessionSchema.safeParse(
      await response.json().catch(() => undefined),
    );
    if (!parsed.success) throw new SafeError("UPSTREAM_CHANGED");
    const { apiUrl, capabilities, primaryAccounts, username, state } =
      parsed.data;
    let api: URL;
    try {
      api = new URL(apiUrl);
    } catch {
      throw new SafeError("UPSTREAM_CHANGED");
    }
    if (api.origin !== this.config.origin)
      throw new SafeError("UPSTREAM_CHANGED");
    const accountId = primaryAccounts[using.mail];
    if (!accountId) throw new SafeError("UPSTREAM_CHANGED");
    this.sessionState = state;
    const { maxObjectsInGet } = capabilities[using.core];
    return { apiUrl: api.href, accountId, username, maxObjectsInGet };
  }
}
