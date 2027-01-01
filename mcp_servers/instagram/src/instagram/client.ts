import { z } from "zod";
import type { BrowserSession } from "../auth/cdp.ts";
import { SafeError, safeError, type ErrorCode } from "../errors.ts";
import { stage } from "../observability/trace.ts";
import type { Collection } from "../results.ts";
import type { SavedScope } from "./ids.ts";
import { send, type Outgoing } from "./network.ts";
import {
  operations,
  type Mutation,
  type Operation,
  type Query,
} from "./operations.ts";
import {
  provesRefusal,
  readFailure,
  readReply,
  unexpected,
  type Reply,
} from "./reply.ts";
import { savedPage, type SavedPage } from "./saved.ts";

export type WriteOutcome<T> =
  | { kind: "done"; value: T }
  | { kind: "refused"; code: ErrorCode }
  | { kind: "unknown"; code: ErrorCode };

const collectionPages = 10;
const acceptLanguage = "en-US,en;q=0.9";

async function exchange(
  origin: URL,
  outgoing: Outgoing,
  signal: AbortSignal,
): Promise<Reply> {
  let answer;
  try {
    answer = await send(origin, outgoing, signal);
  } catch (error) {
    return readFailure(error);
  }
  return readReply(answer);
}

function parse<R extends z.ZodType>(schema: R, reply: Reply): z.output<R> {
  if (reply.kind !== "data") throw unexpected(reply);
  const parsed = schema.safeParse(reply.data);
  if (!parsed.success) throw new SafeError("UPSTREAM_CHANGED");
  return parsed.data;
}

function savedPath(scope: SavedScope, maxId: string | null): Outgoing["path"] {
  const query =
    maxId === null ? "" : `?${new URLSearchParams({ max_id: maxId })}`;
  return scope.kind === "collection"
    ? `/api/v1/feed/collection/${scope.collection_id}/posts/${query}`
    : `/api/v1/feed/saved/posts/${query}`;
}

export class InstagramClient {
  private browser: BrowserSession;
  private token: string;
  private origin: URL;
  private constructor(browser: BrowserSession, token: string, origin: URL) {
    this.browser = browser;
    this.token = token;
    this.origin = origin;
  }

  static async connect(
    browser: BrowserSession,
    origin: URL,
    signal: AbortSignal,
  ): Promise<{ accountId: string; value: InstagramClient }> {
    return stage("auth.identity", async () => {
      const reply = await exchange(
        origin,
        {
          method: "GET",
          path: "/",
          headers: {
            Cookie: browser.cookie,
            "User-Agent": browser.userAgent,
            Accept: "text/html",
            "Accept-Language": acceptLanguage,
            "Sec-Fetch-Site": "none",
            "Sec-Fetch-Dest": "document",
          },
        },
        signal,
      );
      if (reply.kind !== "html") throw unexpected(reply);
      const viewer = /"appScopedIdentity":"([0-9]+)"/.exec(reply.body)?.[1];
      const token = /"DTSGInitialData",\[\],\{"token":"([^"\\]+)"/.exec(
        reply.body,
      )?.[1];
      if (viewer !== browser.accountId || token === undefined)
        throw new SafeError("AUTH_REQUIRED");
      return {
        accountId: browser.accountId,
        value: new InstagramClient(browser, token, origin),
      };
    });
  }

  async collections(
    signal: AbortSignal,
  ): Promise<{ items: Collection[]; has_more: boolean }> {
    const variables = {
      collection_types: ["MEDIA"],
      first: 50,
    } satisfies z.input<typeof operations.collections.variables>;
    let page = await this.query(operations.collections, variables, signal);
    const items = page.edges.map(({ node }) => node);
    for (let read = 1; page.page_info.has_next_page; read++) {
      if (read === collectionPages) return { items, has_more: true };
      page = await this.query(
        operations.moreCollections,
        { ...variables, after: page.page_info.end_cursor },
        signal,
      );
      items.push(...page.edges.map(({ node }) => node));
    }
    return { items, has_more: false };
  }

  async saved(
    scope: SavedScope,
    maxId: string | null,
    signal: AbortSignal,
    refreshed: boolean,
  ): Promise<SavedPage> {
    return stage("upstream.request", async () => {
      const reply = await exchange(
        this.origin,
        {
          method: "GET",
          path: savedPath(scope, maxId),
          headers: this.headers(),
        },
        signal,
      );
      if (reply.kind === "html" && scope.kind === "collection" && refreshed)
        throw new SafeError("COLLECTION_UNAVAILABLE");
      return parse(savedPage, reply);
    });
  }

  async query<V extends z.ZodType, R extends z.ZodType>(
    operation: Query<V, R>,
    variables: z.input<V>,
    signal: AbortSignal,
  ): Promise<z.output<R>> {
    return stage("upstream.request", async () =>
      parse(operation.response, await this.post(operation, variables, signal)),
    );
  }

  async mutate<V extends z.ZodType, R extends z.ZodType>(
    operation: Mutation<V, R>,
    variables: z.output<V>,
    signal: AbortSignal,
  ): Promise<WriteOutcome<z.output<R>>> {
    let refused = false;
    try {
      const value = await stage("upstream.request", async () => {
        const reply = await this.post(operation, variables, signal);
        refused = provesRefusal(reply);
        return parse(operation.response, reply);
      });
      return { kind: "done", value };
    } catch (error) {
      return {
        kind: refused ? "refused" : "unknown",
        code: safeError(error).code,
      };
    }
  }

  private post(
    operation: Operation<"query" | "mutation", z.ZodType, z.ZodType>,
    variables: unknown,
    signal: AbortSignal,
  ): Promise<Reply> {
    return exchange(
      this.origin,
      {
        method: "POST",
        path: "/api/graphql",
        headers: {
          ...this.headers(),
          Origin: "https://www.instagram.com",
          "Content-Type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({
          doc_id: operation.doc_id,
          variables: JSON.stringify(operation.variables.parse(variables)),
          fb_dtsg: this.token,
        }).toString(),
      },
      signal,
    );
  }

  private headers() {
    return {
      Cookie: this.browser.cookie,
      "User-Agent": this.browser.userAgent,
      Accept: "*/*",
      "Accept-Language": acceptLanguage,
      "X-IG-App-ID": "936619743392459",
      "X-CSRFToken": this.browser.csrfToken,
      Referer: "https://www.instagram.com/",
      "Sec-Fetch-Site": "same-origin",
      "Sec-Fetch-Dest": "empty",
    };
  }
}
