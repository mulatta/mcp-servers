import type { VideoFilter } from "../../src/filter.ts";
import type { Paginator } from "../../src/pagination.ts";
import {
  cursorKey,
  readTools,
  type Cursor,
  type ListRequest,
  type ReadArguments,
  type ReadRequest,
} from "../../src/request.ts";
import type { Reader } from "../../src/server.ts";
import type { ReadToolName, ToolName } from "../../src/tools.ts";
import type { YoutubeClient } from "../../src/youtube/client.ts";
import {
  resultEnvelope,
  type DetailsResult,
  type Result,
} from "../../src/results.ts";
import {
  sortToken,
  type ContinuationToken,
  type Item,
  type Page,
} from "../../src/youtube/normalize.ts";
import {
  browseBody,
  type ChannelId,
  type PlaylistId,
  type QueryText,
  type Source,
} from "../../src/youtube/source.ts";

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
function holds<_T extends true>() {}

declare const reader: Reader;
declare const paginator: Paginator;
declare const client: YoutubeClient;
declare const channel_id: ChannelId;
declare const playlist_id: PlaylistId;
declare const cursor: Cursor;
declare const token: ContinuationToken;
declare const signal: AbortSignal;
declare const request: ListRequest;
declare const history: ReadRequest<"youtube_get_watch_history">;
declare const details: ReadRequest<"youtube_get_playlist_details">;
declare const query: QueryText;
declare const raw: unknown;
declare const video: Item<"videos">;
declare const comment: Item<"comments">;

holds<Equal<ReadRequest["tool"], ReadToolName>>();
holds<Equal<ListRequest["tool"], ToolName>>();
holds<Equal<ListRequest["cursor"], Cursor | null>>();
holds<Equal<typeof details.playlist_id, PlaylistId>>();
holds<
  Equal<ReadRequest<"youtube_get_watch_later">["filter"], VideoFilter | null>
>();
holds<
  Equal<
    ReadRequest<"youtube_get_watch_history">["source"]["query"],
    QueryText | null
  >
>();
holds<
  Equal<
    ReadRequest<"youtube_get_channel_videos">["source"]["kind"],
    "channel_videos" | "channel_search"
  >
>();
holds<Equal<DetailsResult["playlist_id"], PlaylistId>>();
holds<
  Equal<
    keyof ReadRequest<"youtube_get_liked_videos">,
    "tool" | "limit" | "cursor" | "source"
  >
>();

export const legal = () => [
  {
    channel_id: "UC",
    sort: "popular",
  } satisfies ReadArguments<"youtube_get_channel_videos">,
  {
    title_contains: "a",
    max_duration_seconds: 60,
  } satisfies ReadArguments<"youtube_get_watch_later">,
  reader(readTools.youtube_get_playlist_details.parse({}), signal),
  paginator.read(request, signal),
  client.page(request.source, signal, token),
  client.page(history.source, signal) satisfies Promise<Page<"history">>,
  client.details(details.playlist_id, signal),
];

export const illegal = () => [
  // @ts-expect-error a playlist has no sort, because its menu writes
  { kind: "videos", playlist_id, sort: "oldest" } satisfies Source,
  // @ts-expect-error an unparsed string is not an ID
  { kind: "videos", playlist_id: "PL" } satisfies Source,
  // @ts-expect-error a channel ID is not a playlist ID
  { kind: "videos", playlist_id: channel_id } satisfies Source,
  // @ts-expect-error unparsed text may be blank, which would read plain history
  { kind: "history", query: "" } satisfies Source,
  {
    kind: "channel_search",
    channel_id,
    query,
    // @ts-expect-error a search has its own order
    sort: "oldest",
  } satisfies Source,
  {
    kind: "channel_videos",
    channel_id,
    sort: "latest",
    // @ts-expect-error a sorted listing has no query
    query,
  } satisfies Source,
  // @ts-expect-error an order YouTube does not offer
  { kind: "channel_videos", channel_id, sort: "views" } satisfies Source,
  // @ts-expect-error a search needs its query
  { kind: "channel_search", channel_id } satisfies Source,
  {
    tool: "youtube_get_watch_history",
    limit: 50,
    cursor: null,
    // @ts-expect-error a tool reads only its own source
    source: { kind: "channels" },
  } satisfies ReadRequest<"youtube_get_watch_history">,

  {
    tool: "youtube_get_liked_videos",
    limit: 50,
    cursor: null,
    source: { kind: "videos", playlist_id },
    // @ts-expect-error liked videos take no filter
    filter: null,
  } satisfies ReadRequest<"youtube_get_liked_videos">,

  // @ts-expect-error a loose bag of arguments is not a request
  paginator.read({ limit: 1, channel_id: "UC" }, signal),
  // @ts-expect-error details never page
  paginator.read(details, signal),
  // @ts-expect-error details have no cursor to key
  cursorKey(details),

  {
    playlist_id: "PL",
    // @ts-expect-error a playlist read takes no sort argument
    sort: "oldest",
  } satisfies ReadArguments<"youtube_get_playlist">,
  // @ts-expect-error Watch Later is filtered, not searched
  { query: "a" } satisfies ReadArguments<"youtube_get_watch_later">,

  // @ts-expect-error a history read gives no comments
  client.page(history.source, signal) satisfies Promise<Page<"comments">>,
  // @ts-expect-error the caller's cursor never goes to YouTube
  client.page(request.source, signal, cursor),
  // @ts-expect-error YouTube's token is never handed out as a cursor
  resultEnvelope("youtube_list_playlists", "account", [], token),
  // @ts-expect-error only a parse or newCursor makes a cursor
  crypto.randomUUID() satisfies Cursor,
  // @ts-expect-error the client gets no filter, cursor or limit
  client.page(request, signal),
  // @ts-expect-error an unparsed string is not a playlist ID
  client.details("PL", signal),
  // @ts-expect-error a request body has no room for a playlist edit
  browseBody({ kind: "videos", playlist_id }).actions,

  // @ts-expect-error latest is the page itself, not an option to follow
  sortToken(raw, "latest"),
  // @ts-expect-error a missing option has to be handled
  client.page(request.source, signal, sortToken(raw, "oldest")),

  {
    account_id: "a",
    items: [],
    next_cursor: null,
    has_more: false,
    // @ts-expect-error callers parse the result strictly, so it gains no field
    scanned: 1,
  } satisfies Result,
  {
    account_id: "a",
    // @ts-expect-error a playlist holds no comments
    items: [video, comment],
    next_cursor: null,
    has_more: false,
  } satisfies Result<"youtube_get_playlist">,
  // @ts-expect-error only the feed marks upcoming videos
  { ...video, group_label: null, is_upcoming: true } satisfies Item<"history">,
  // @ts-expect-error a channel ID is not a video ID
  { ...video, video_id: channel_id } satisfies Item<"videos">,
  {
    account_id: "a",
    items: [],
    next_cursor: null,
    has_more: true,
    // @ts-expect-error more pages need a cursor
  } satisfies Result,
  // @ts-expect-error a reader returns a result of some read tool
  (async () => ({ anything: 1 })) satisfies Reader,
];
