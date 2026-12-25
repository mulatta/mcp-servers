import { AsyncLocalStorage } from "node:async_hooks";
import { Innertube, Log, YTNodes } from "youtubei.js";
import { SafeError } from "../errors.ts";
import {
  comments,
  normalize,
  notifications,
  playlistDetails,
  sortToken,
  sortedChannelVideos,
  upNext,
  type ContinuationToken,
  type ListKind,
  type Page,
} from "./normalize.ts";
import { checkResponse } from "./response.ts";
import {
  browseBody,
  commentsBody,
  type Kind,
  type PlaylistId,
  type SourceOf,
} from "./source.ts";
import { stage } from "../observability/trace.ts";

Log.setLevel(Log.Level.NONE);

export type Network = (request: Request) => Promise<Response>;

// Every authenticated request must name its route; nothing else leaves with cookies.
const routes = {
  browse: "/youtubei/v1/browse",
  next: "/youtubei/v1/next",
  edit_playlist: "/youtubei/v1/browse/edit_playlist",
  create_playlist: "/youtubei/v1/playlist/create",
  delete_playlist: "/youtubei/v1/playlist/delete",
  like: "/youtubei/v1/like/like",
  remove_like: "/youtubei/v1/like/removelike",
  subscribe: "/youtubei/v1/subscription/subscribe",
  unsubscribe: "/youtubei/v1/subscription/unsubscribe",
  add_comment: "/youtubei/v1/comment/create_comment",
  add_reply: "/youtubei/v1/comment/create_comment_reply",
  comment_action: "/youtubei/v1/comment/perform_comment_action",
  channel_notifications: "/youtubei/v1/notification/modify_channel_preference",
} as const;
export type Route = keyof typeof routes;

// Tracks whether a write left the process, whether YouTube refused it
// outright, and the HTTP status it answered with, for diagnostics.
export type Attempt = {
  dispatched: boolean;
  rejected: boolean;
  status?: number;
};

type Read<K extends Kind> = {
  route: "browse" | "next";
  body: (source: SourceOf<K>) => Record<string, unknown>;
  read: (raw: unknown, continued: boolean) => Page<K>;
  // An order that YouTube offers only as a link on the first page.
  reorder?: {
    token: (source: SourceOf<K>, first: unknown) => ContinuationToken | null;
    read: (raw: unknown) => Page<K>;
  };
};

function library<K extends ListKind>(kind: K): Read<K> {
  return {
    route: "browse",
    body: browseBody,
    read: (raw, continued) => normalize(raw, kind, { continuation: continued }),
  };
}

const reads: { [K in Kind]: Read<K> } = {
  playlists: library("playlists"),
  videos: library("videos"),
  history: library("history"),
  channels: library("channels"),
  channel_videos: {
    ...library("channel_videos"),
    reorder: {
      token({ sort }, first) {
        if (sort === "latest") return null;
        const token = sortToken(first, sort);
        if (!token) throw new SafeError("SORT_UNAVAILABLE");
        return token;
      },
      read: sortedChannelVideos,
    },
  },
  channel_search: library("channel_search"),
  subscription_feed: library("subscription_feed"),
  home_feed: library("home_feed"),
  up_next: {
    route: "next",
    body: ({ video_id }) => ({ videoId: video_id }),
    read: upNext,
  },
  notifications: { route: "browse", body: browseBody, read: notifications },
  comments: { route: "next", body: commentsBody, read: comments },
  comment_replies: { route: "next", body: commentsBody, read: comments },
};

const active = new AsyncLocalStorage<{
  signal: AbortSignal;
  paths: ReadonlySet<string>;
  attempt: Attempt | undefined;
}>();
const scope = (
  signal: AbortSignal,
  granted: readonly Route[],
  attempt?: Attempt,
) => ({
  signal,
  paths: new Set(granted.map((route) => routes[route])),
  attempt,
});

export class YoutubeClient {
  private client: Innertube;
  private constructor(client: Innertube) {
    this.client = client;
  }

  static async connect(
    cookie: string,
    signal: AbortSignal,
    network: Network = (request) => fetch(request),
  ) {
    return stage("auth.identity", async () => {
      const client = await active.run(scope(signal, ["browse"]), () =>
        Innertube.create({
          cookie,
          account_index: 0,
          retrieve_player: false,
          enable_session_cache: false,
          generate_session_locally: true,
          retrieve_innertube_config: false,
          lang: "en",
          location: "US",
          fetch: Object.assign(
            async (input: RequestInfo | URL, init?: RequestInit) => {
              const current = active.getStore();
              if (!current) throw new SafeError("UPSTREAM_UNAVAILABLE");
              const { signal, paths, attempt } = current;
              signal.throwIfAborted();
              const request = new Request(input, {
                ...init,
                signal,
                redirect: "error",
              });
              const url = new URL(request.url);
              if (
                url.origin !== "https://www.youtube.com" ||
                request.method !== "POST" ||
                !paths.has(url.pathname)
              )
                throw new SafeError("UPSTREAM_UNAVAILABLE");
              const writing = attempt && url.pathname !== routes.browse;
              if (writing) attempt.dispatched = true;
              let response: Response;
              try {
                response = await network(request);
              } catch {
                throw new SafeError("UPSTREAM_UNAVAILABLE");
              }
              if (writing) attempt.status = response.status;
              try {
                await checkResponse(response);
              } catch (error) {
                // Only a client-error status proves the write was refused, not applied.
                if (writing && response.status >= 400 && response.status < 500)
                  attempt.rejected = true;
                throw error;
              }
              return response;
            },
            {
              preconnect() {
                throw new SafeError("UPSTREAM_UNAVAILABLE");
              },
            },
          ),
        }),
      );
      const value = new YoutubeClient(client);
      const accountId = await value.use(signal, async (client) => {
        // A fixed account settings read provides channel identity, not a name or handle.
        const page = await stage("upstream.request", () =>
          client.actions.execute("/browse", {
            browseId: "SPaccount_advanced",
            parse: true,
          }),
        );
        const ids = new Set(
          page.contents_memo
            ?.getType(YTNodes.CopyLink)
            .map((link) => link.short_url)
            .filter((id) => /^UC[A-Za-z0-9_-]{22}$/.test(id)),
        );
        if (ids.size !== 1) throw new SafeError("AUTH_REQUIRED");
        return [...ids][0]!;
      });
      return { accountId, value };
    });
  }

  async page<K extends Kind>(
    source: SourceOf<K>,
    signal: AbortSignal,
    continuation?: ContinuationToken,
  ): Promise<Page<K>> {
    const { route, body, read, reorder }: Read<K> = reads[source.kind as K];
    return this.use(
      signal,
      async (client) => {
        const execute = async (request: Record<string, unknown>) =>
          (
            await stage("upstream.request", () =>
              client.actions.execute(`/${route}`, { ...request, parse: false }),
            )
          ).data as unknown;
        const raw = await execute(
          continuation ? { continuation } : body(source),
        );
        const first = await stage("normalize", () => read(raw, !!continuation));
        if (continuation || (!first.items.length && !first.continuation))
          return first;
        const order = reorder?.token(source, raw);
        if (!order) return first;
        const reordered = await execute({ continuation: order });
        return stage("normalize", () => reorder!.read(reordered));
      },
      [route],
    );
  }

  async details(playlistId: PlaylistId, signal: AbortSignal) {
    return this.use(signal, async (client) => {
      const response = await stage("upstream.request", () =>
        client.actions.execute("/browse", {
          browseId: `VL${playlistId}`,
          parse: false,
        }),
      );
      return stage("normalize", () => playlistDetails(response.data));
    });
  }

  async use<T>(
    signal: AbortSignal,
    operation: (client: Innertube) => Promise<T>,
    granted: readonly Route[] = ["browse"],
    attempt?: Attempt,
  ): Promise<T> {
    signal.throwIfAborted();
    try {
      return await active.run(scope(signal, granted, attempt), () =>
        operation(this.client),
      );
    } catch (error) {
      if (error instanceof SafeError) throw error;
      throw new SafeError("UPSTREAM_CHANGED");
    }
  }
}
