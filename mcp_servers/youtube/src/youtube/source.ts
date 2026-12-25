import { z } from "zod";

export const playlistId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{2,150}$/)
  .brand<"PlaylistId">();
export type PlaylistId = z.output<typeof playlistId>;

export const channelId = z
  .string()
  .regex(/^UC[A-Za-z0-9_-]{22}$/)
  .brand<"ChannelId">();
export type ChannelId = z.output<typeof channelId>;

export const queryText = z.string().trim().min(1).max(200).brand<"QueryText">();
export type QueryText = z.output<typeof queryText>;

export const channelSort = z.enum(["latest", "popular", "oldest"]);
export type ChannelSort = z.output<typeof channelSort>;

export type Source =
  | { kind: "playlists" }
  | { kind: "videos"; playlist_id: PlaylistId }
  | { kind: "history"; query: QueryText | null }
  | { kind: "channels" }
  | { kind: "channel_videos"; channel_id: ChannelId; sort: ChannelSort }
  | { kind: "channel_search"; channel_id: ChannelId; query: QueryText }
  | { kind: "subscription_feed" }
  | { kind: "notifications" };
export type Kind = Source["kind"];

// Browse params selecting a channel's Videos tab, newest first.
export const channelVideosParams = "EgZ2aWRlb3PyBgQKAjoA";
const channelSearchParams = "EgZzZWFyY2jyBgQKAloA";

export function browseBody(source: Source): {
  browseId: string;
  params?: string;
  query?: QueryText;
} {
  switch (source.kind) {
    case "playlists":
      return { browseId: "FEplaylist_aggregation" };
    case "videos":
      return { browseId: `VL${source.playlist_id}` };
    case "history":
      return source.query === null
        ? { browseId: "FEhistory" }
        : { browseId: "FEhistory", query: source.query };
    case "channels":
      return { browseId: "FEchannels" };
    case "channel_videos":
      return { browseId: source.channel_id, params: channelVideosParams };
    case "channel_search":
      return {
        browseId: source.channel_id,
        params: channelSearchParams,
        query: source.query,
      };
    case "subscription_feed":
      return { browseId: "FEsubscriptions" };
    case "notifications":
      return { browseId: "FEnotifications_inbox" };
  }
}
