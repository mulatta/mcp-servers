import type { ToolName } from "../../src/tools.ts";

export const commentId = "UgxFixture0000000000001AaAB";
export const requiredArguments: Partial<Record<ToolName, object>> = {
  youtube_get_playlist: { playlist_id: "PLfixture" },
  youtube_get_channel_videos: { channel_id: "UCfixture000000000000001" },
  youtube_get_up_next: { video_id: "v0000000001" },
  youtube_get_comments: { video_id: "v0000000001" },
  youtube_get_comment_replies: {
    video_id: "v0000000001",
    comment_id: commentId,
  },
};

type Fields = { properties?: object; author?: object; toolbar?: object };
export const entity = (id: string, fields: Fields = {}) => ({
  payload: {
    commentEntityPayload: {
      key: `key-${id}`,
      properties: {
        commentId: id,
        content: { content: `Fixture text ${id}` },
        publishedTime: "2 days ago",
        ...fields.properties,
      },
      author: {
        channelId: "UCfixture000000000000002",
        displayName: "@fixture",
        isCreator: false,
        isCurrentUser: false,
        ...fields.author,
      },
      toolbar: {
        likeCountNotliked: "1.2K",
        replyCount: "3",
        ...fields.toolbar,
      },
    },
  },
});
export const reply = (id: string) => ({
  commentViewModel: { commentKey: `key-${id}` },
});
export const thread = (id: string, view: object = {}) => ({
  commentThreadRenderer: {
    commentViewModel: {
      commentViewModel: { commentKey: `key-${id}`, ...view },
    },
  },
});
const command = (token: string) => ({
  continuationCommand: {
    token,
    request: "CONTINUATION_REQUEST_TYPE_WATCH_NEXT",
  },
});
export const more = (token: string) => ({
  continuationItemRenderer: { continuationEndpoint: command(token) },
});
export const moreButton = (token: string) => ({
  continuationItemRenderer: {
    button: { buttonRenderer: { command: command(token) } },
  },
});

export const firstPage = (
  continuationItems: unknown[] | undefined,
  mutations: unknown[] = [],
) => ({
  onResponseReceivedEndpoints: [
    {
      reloadContinuationItemsCommand: {
        slot: "RELOAD_CONTINUATION_SLOT_HEADER",
        continuationItems: [{ commentsHeaderRenderer: {} }],
      },
    },
    {
      reloadContinuationItemsCommand: {
        slot: "RELOAD_CONTINUATION_SLOT_BODY",
        ...(continuationItems ? { continuationItems } : {}),
      },
    },
  ],
  frameworkUpdates: { entityBatchUpdate: { mutations } },
});
export const appended = (
  continuationItems: unknown[],
  mutations: unknown[] = [],
) => ({
  onResponseReceivedEndpoints: [
    { appendContinuationItemsAction: { continuationItems } },
  ],
  frameworkUpdates: { entityBatchUpdate: { mutations } },
});
export const commentBox = (createCommentParams: string) => ({
  onResponseReceivedEndpoints: [
    {
      reloadContinuationItemsCommand: {
        slot: "RELOAD_CONTINUATION_SLOT_HEADER",
        continuationItems: [
          {
            commentsHeaderRenderer: {
              createRenderer: {
                commentSimpleboxRenderer: {
                  submitButton: {
                    buttonRenderer: {
                      serviceEndpoint: {
                        createCommentEndpoint: { createCommentParams },
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      },
    },
  ],
});
export const commentsPage = firstPage([thread(commentId)], [entity(commentId)]);
