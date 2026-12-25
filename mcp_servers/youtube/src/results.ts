import { z } from "zod";
import type { Cursor, ReadRequest } from "./request.ts";
import type { ToolName } from "./tools.ts";
import {
  itemSchemas,
  type Item,
  type PlaylistDetails,
} from "./youtube/normalize.ts";
import type { PlaylistId } from "./youtube/source.ts";

function listOf<I extends z.ZodObject>(item: I) {
  const page = { account_id: z.string().min(1), items: z.array(item) };
  return z.discriminatedUnion("has_more", [
    z.strictObject({
      ...page,
      next_cursor: z.string(),
      has_more: z.literal(true),
    }),
    z.strictObject({
      ...page,
      next_cursor: z.null(),
      has_more: z.literal(false),
    }),
  ]);
}

type ItemOf<N extends ToolName> = Item<ReadRequest<N>["source"]["kind"]>;

export const resultSchemas = {
  youtube_list_playlists: listOf(itemSchemas.playlists),
  youtube_get_playlist: listOf(itemSchemas.videos),
  youtube_get_watch_later: listOf(itemSchemas.videos),
  youtube_get_liked_videos: listOf(itemSchemas.videos),
  youtube_get_watch_history: listOf(itemSchemas.history),
  youtube_list_subscriptions: listOf(itemSchemas.channels),
  youtube_get_channel_videos: listOf(itemSchemas.channel_videos),
  youtube_get_subscription_feed: listOf(itemSchemas.subscription_feed),
  youtube_get_home_feed: listOf(itemSchemas.home_feed),
  youtube_get_up_next: listOf(itemSchemas.up_next),
  youtube_get_notifications: listOf(itemSchemas.notifications),
  youtube_get_comments: listOf(itemSchemas.comments),
  youtube_get_comment_replies: listOf(itemSchemas.comment_replies),
} satisfies { [N in ToolName]: z.ZodType<{ items: ItemOf<N>[] }> };

export type Result<N extends ToolName = ToolName> = z.output<
  (typeof resultSchemas)[N]
>;
export type DetailsResult = {
  account_id: string;
  playlist_id: PlaylistId;
} & PlaylistDetails;

export function resultEnvelope(
  tool: ToolName,
  accountId: string,
  items: Item[],
  cursor: Cursor | null,
): Result {
  return resultSchemas[tool].parse({
    account_id: accountId,
    items,
    next_cursor: cursor,
    has_more: cursor !== null,
  });
}
