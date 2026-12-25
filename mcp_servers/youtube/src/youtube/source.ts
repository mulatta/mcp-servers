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

export const videoId = z
  .string()
  .regex(/^[A-Za-z0-9_-]{11}$/)
  .brand<"VideoId">();
export type VideoId = z.output<typeof videoId>;

export const commentId = z
  .string()
  .regex(/^Ug[A-Za-z0-9_-]{8,60}$/)
  .brand<"CommentId">();
export type CommentId = z.output<typeof commentId>;

export const commentSort = z.enum(["top", "newest"]);
export type CommentSort = z.output<typeof commentSort>;

export const queryText = z.string().trim().min(1).max(200).brand<"QueryText">();
export type QueryText = z.output<typeof queryText>;

export const channelSort = z.enum(["latest", "popular", "oldest"]);
export type ChannelSort = z.output<typeof channelSort>;

export type BrowseSource =
  | { kind: "playlists" }
  | { kind: "videos"; playlist_id: PlaylistId }
  | { kind: "history"; query: QueryText | null }
  | { kind: "channels" }
  | { kind: "channel_videos"; channel_id: ChannelId; sort: ChannelSort }
  | { kind: "channel_search"; channel_id: ChannelId; query: QueryText }
  | { kind: "subscription_feed" }
  | { kind: "notifications" };
export type CommentSource =
  | { kind: "comments"; video_id: VideoId; sort: CommentSort }
  | { kind: "comment_replies"; video_id: VideoId; comment_id: CommentId };
export type Source = BrowseSource | CommentSource;
export type Kind = Source["kind"];

export function isCommentSource(source: Source): source is CommentSource {
  return source.kind === "comments" || source.kind === "comment_replies";
}

// Browse params selecting a channel's Videos tab, newest first.
export const channelVideosParams = "EgZ2aWRlb3PyBgQKAjoA";
const channelSearchParams = "EgZzZWFyY2jyBgQKAloA";

export function browseBody(source: BrowseSource): {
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

function varint(value: number): number[] {
  return value < 128 ? [value] : [(value & 127) | 128, ...varint(value >> 7)];
}
function field(id: number, value: number | string | Buffer): Buffer {
  if (typeof value === "number")
    return Buffer.from([...varint(id << 3), ...varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([
    Buffer.from([...varint((id << 3) | 2), ...varint(bytes.length)]),
    bytes,
  ]);
}

// Field numbers are those of GetCommentsSectionParams in YouTube.js 18.3.0,
// which encodes no token for the replies.
export function commentsBody(source: CommentSource): { continuation: string } {
  const [list, target] =
    source.kind === "comments"
      ? [
          field(
            4,
            Buffer.concat([
              field(4, source.video_id),
              field(6, { top: 0, newest: 1 }[source.sort]),
              field(15, 2),
            ]),
          ),
          "comments-section",
        ]
      : [
          field(
            3,
            Buffer.concat([
              field(2, source.comment_id),
              field(4, field(1, 0)),
              field(6, source.video_id),
              field(8, 1),
              field(9, 10),
            ]),
          ),
          `comment-replies-item-${source.comment_id}`,
        ];
  const token = Buffer.concat([
    field(2, field(2, source.video_id)),
    field(3, 6),
    field(6, Buffer.concat([list, field(8, target)])),
  ]);
  return { continuation: encodeURIComponent(token.toString("base64")) };
}
