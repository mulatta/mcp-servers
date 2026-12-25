import { z } from "zod";
import { SafeError } from "./errors.ts";
import {
  activeFilter,
  boundsInOrder,
  filterFields,
  type VideoFilter,
} from "./filter.ts";
import type { ReadToolName, ToolName } from "./tools.ts";
import {
  channelId,
  channelSort,
  commentId,
  commentSort,
  playlistId,
  queryText,
  videoId,
  type Source,
} from "./youtube/source.ts";

const cursorId = z.uuidv4().lowercase().brand<"Cursor">();
export type Cursor = z.output<typeof cursorId>;

export function newCursor(): Cursor {
  return cursorId.parse(crypto.randomUUID());
}

function parseCursor(value: string | undefined): Cursor | null {
  if (value === undefined) return null;
  const parsed = cursorId.safeParse(value);
  if (!parsed.success) throw new SafeError("CURSOR_INVALID");
  return parsed.data;
}

const paging = {
  limit: z.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(256).optional(),
};

// The MCP SDK publishes an empty schema for anything but a ZodObject.
function list<
  N extends ToolName,
  I extends z.ZodObject<typeof paging>,
  R extends { source: Source; filter?: VideoFilter | null },
>(
  tool: N,
  input: I,
  read: (fields: Omit<z.output<I>, keyof typeof paging>) => R,
) {
  return {
    input,
    parse(raw: unknown) {
      const { limit, cursor, ...fields } = input.parse(raw);
      return { tool, limit, cursor: parseCursor(cursor), ...read(fields) };
    },
  };
}

const watchLater = playlistId.parse("WL");
const likedVideos = playlistId.parse("LL");
const boundsError =
  "min_duration_seconds must not exceed max_duration_seconds.";
const detailsInput = z.strictObject({ playlist_id: playlistId });

export const readTools = {
  youtube_list_playlists: list(
    "youtube_list_playlists",
    z.strictObject(paging),
    () => ({ source: { kind: "playlists" } }),
  ),
  youtube_get_playlist: list(
    "youtube_get_playlist",
    z
      .strictObject({ ...paging, playlist_id: playlistId, ...filterFields })
      .refine(boundsInOrder, boundsError),
    ({ playlist_id, ...filter }) => ({
      source: { kind: "videos", playlist_id },
      filter: activeFilter(filter),
    }),
  ),
  youtube_get_watch_later: list(
    "youtube_get_watch_later",
    z
      .strictObject({ ...paging, ...filterFields })
      .refine(boundsInOrder, boundsError),
    (filter) => ({
      source: { kind: "videos", playlist_id: watchLater },
      filter: activeFilter(filter),
    }),
  ),
  youtube_get_liked_videos: list(
    "youtube_get_liked_videos",
    z.strictObject(paging),
    () => ({ source: { kind: "videos", playlist_id: likedVideos } }),
  ),
  youtube_get_watch_history: list(
    "youtube_get_watch_history",
    z.strictObject({ ...paging, query: queryText.optional() }),
    ({ query }) => ({ source: { kind: "history", query: query ?? null } }),
  ),
  youtube_list_subscriptions: list(
    "youtube_list_subscriptions",
    z.strictObject(paging),
    () => ({ source: { kind: "channels" } }),
  ),
  youtube_get_channel_videos: list(
    "youtube_get_channel_videos",
    z
      .strictObject({
        ...paging,
        channel_id: channelId,
        sort: channelSort.optional(),
        query: queryText.optional(),
      })
      .refine(
        ({ sort, query }) => sort === undefined || query === undefined,
        "Give sort or query, not both: a channel search has its own order.",
      ),
    ({ channel_id, sort, query }) => ({
      source:
        query === undefined
          ? { kind: "channel_videos", channel_id, sort: sort ?? "latest" }
          : { kind: "channel_search", channel_id, query },
    }),
  ),
  youtube_get_subscription_feed: list(
    "youtube_get_subscription_feed",
    z.strictObject(paging),
    () => ({ source: { kind: "subscription_feed" } }),
  ),
  youtube_get_home_feed: list(
    "youtube_get_home_feed",
    z.strictObject(paging),
    () => ({ source: { kind: "home_feed" } }),
  ),
  youtube_get_up_next: list(
    "youtube_get_up_next",
    z.strictObject({ ...paging, video_id: videoId }),
    ({ video_id }) => ({ source: { kind: "up_next", video_id } }),
  ),
  youtube_get_notifications: list(
    "youtube_get_notifications",
    z.strictObject(paging),
    () => ({ source: { kind: "notifications" } }),
  ),
  youtube_get_comments: list(
    "youtube_get_comments",
    z.strictObject({
      ...paging,
      video_id: videoId,
      sort: commentSort.optional(),
    }),
    ({ video_id, sort }) => ({
      source: { kind: "comments", video_id, sort: sort ?? "top" },
    }),
  ),
  youtube_get_comment_replies: list(
    "youtube_get_comment_replies",
    z.strictObject({ ...paging, video_id: videoId, comment_id: commentId }),
    ({ video_id, comment_id }) => ({
      source: { kind: "comment_replies", video_id, comment_id },
    }),
  ),
  youtube_get_playlist_details: {
    input: detailsInput,
    parse: (raw: unknown) => ({
      tool: "youtube_get_playlist_details" as const,
      ...detailsInput.parse(raw),
    }),
  },
} satisfies {
  [N in ReadToolName]: { input: z.ZodObject; parse(raw: unknown): { tool: N } };
};

type ReadTools = typeof readTools;
export type ReadArguments<N extends ReadToolName> = z.input<
  ReadTools[N]["input"]
>;
export type ReadRequest<N extends ReadToolName = ReadToolName> = ReturnType<
  ReadTools[N]["parse"]
>;
export type ListRequest = ReadRequest<ToolName>;

type Json =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly Json[]
  | { readonly [key: string]: Json };

export function cursorKey({ cursor: _, ...request }: ListRequest): string {
  return JSON.stringify(request satisfies Json);
}
