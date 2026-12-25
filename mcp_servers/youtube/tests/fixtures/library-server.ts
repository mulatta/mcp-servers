import { commentsPage } from "./comments.ts";
import { accountPage } from "./account.ts";
import playlists from "./library/playlists.json" with { type: "json" };
import history from "./library/history.json" with { type: "json" };
import channels from "./library/channels.json" with { type: "json" };
import channelVideos from "./library/channel-videos.json" with { type: "json" };
import subscriptionFeed from "./library/subscription-feed.json" with { type: "json" };
import notifications from "./library/notifications.json" with { type: "json" };
import { home, watch } from "./recommendations.ts";
import { cdpFixture, cookie } from "./cdp.ts";
import { SessionProvider } from "../../src/auth/session.ts";
import { YoutubeClient } from "../../src/youtube/client.ts";
import { acquireCookies } from "../../src/auth/cdp.ts";
import { serve } from "../../src/serve.ts";

export async function libraryServer(
  options: {
    pages?: number[];
    now?: () => number;
    cookieValue?: string;
    onChannelSearch?: (body: Record<string, unknown>) => unknown;
    channelPage?: unknown;
    onComments?: (body: Record<string, unknown>) => unknown;
    // Answers non-browse (write) routes; without it they fail like before.
    onWrite?: (
      path: string,
      body: Record<string, unknown>,
    ) => Response | Promise<Response>;
  } = {},
) {
  const browser = await cdpFixture({
    cookies: [cookie({ value: options.cookieValue ?? "fixture-secret" })],
  });
  const pages = options.pages ?? [2];
  let accountId = "UCaaaaaaaaaaaaaaaaaaaaaa";
  let authFailures = 0;
  let failedRead = 0;
  let reads = 0;
  let stall = false;
  let aborted = 0;
  const paths: string[] = [];
  const upstream = await serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const path = new URL(req.url).pathname;
      paths.push(path);
      const body = await req.json();
      if (req.method === "POST" && path === "/youtubei/v1/next") {
        reads++;
        if (body.videoId) return Response.json(watch);
        return Response.json(options.onComments?.(body) ?? commentsPage);
      }
      if (
        req.method === "POST" &&
        path !== "/youtubei/v1/browse" &&
        options.onWrite
      )
        return options.onWrite(path, body);
      if (req.method !== "POST" || path !== "/youtubei/v1/browse")
        return new Response(null, { status: 500 });
      if (body.browseId === "SPaccount_advanced")
        return Response.json(accountPage(accountId));
      reads++;
      if (stall)
        return new Promise<Response>((resolve) => {
          req.signal.addEventListener(
            "abort",
            () => {
              aborted++;
              resolve(new Response(null, { status: 499 }));
            },
            { once: true },
          );
        });
      if (reads === failedRead) return new Response(null, { status: 500 });
      if (authFailures-- > 0) return new Response(null, { status: 401 });
      if (body.browseId === "FEplaylist_aggregation")
        return Response.json(playlists);
      if (body.browseId === "FEchannels") return Response.json(channels);
      if (body.browseId === "FEsubscriptions")
        return Response.json(subscriptionFeed);
      if (body.browseId === "FEwhat_to_watch") return Response.json(home);
      if (body.browseId === "FEnotifications_inbox")
        return Response.json(notifications);
      if (options.onChannelSearch && (body.query || body.continuation))
        return Response.json(options.onChannelSearch(body));
      if (/^UC/.test(body.browseId ?? ""))
        return Response.json(options.channelPage ?? channelVideos);
      if (body.continuation === "fixture-next")
        return Response.json({
          onResponseReceivedActions: [
            { appendContinuationItemsAction: { continuationItems: [] } },
          ],
        });
      if (body.browseId === "FEhistory") {
        // The sample's continuation is removed for the finite integration fixture.
        const copy = structuredClone(history);
        const sections =
          copy.contents.twoColumnBrowseResultsRenderer.tabs[0]!.tabRenderer
            .content.sectionListRenderer;
        sections.contents = sections.contents.filter(
          (x) => !("continuationItemRenderer" in x),
        );
        return Response.json(copy);
      }
      const index = body.continuation ? Number(body.continuation) : 0;
      const offset = pages.slice(0, index).reduce((a, b) => a + b, 0);
      const items: unknown[] = Array.from(
        { length: pages[index] ?? 0 },
        (_, i) => ({
          playlistVideoRenderer: {
            videoId: `v${String((offset + i) % 13).padStart(10, "0")}`,
            setVideoId: `set-${offset + i}`,
            title: { simpleText: `Fixture ${offset + i}` },
            isPlayable: true,
          },
        }),
      );
      if (index + 1 < pages.length)
        items.push({
          continuationItemRenderer: {
            continuationEndpoint: {
              continuationCommand: { token: String(index + 1) },
            },
          },
        });
      return Response.json(
        body.continuation
          ? {
              onResponseReceivedActions: [
                { appendContinuationItemsAction: { continuationItems: items } },
              ],
            }
          : {
              contents: { playlistVideoListRenderer: { contents: items } },
              // Lets the details tool read the same fixture playlist.
              metadata: { playlistMetadataRenderer: { title: "Fixture" } },
            },
      );
    },
  });
  const network = (request: Request) => {
    const url = new URL(request.url);
    url.protocol = "http:";
    url.host = `127.0.0.1:${upstream.port}`;
    return fetch(new Request(url, request));
  };
  const sessions = new SessionProvider(
    async (signal) =>
      YoutubeClient.connect(
        await acquireCookies(browser.url, signal),
        signal,
        network,
      ),
    options.now,
  );
  return {
    browser,
    upstream,
    sessions,
    network,
    paths,
    get reads() {
      return reads;
    },
    get aborted() {
      return aborted;
    },
    set stall(value: boolean) {
      stall = value;
    },
    set accountId(id: string) {
      accountId = id;
    },
    set authFailures(count: number) {
      authFailures = count;
    },
    set failedRead(read: number) {
      failedRead = read;
    },
    close() {
      browser.close();
      upstream.stop();
    },
  };
}
