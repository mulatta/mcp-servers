import { z } from "zod";
import { isErrorCode, type ErrorCode } from "./errors.ts";
import {
  accountId,
  collectionId,
  mediaId,
  type CollectionId,
} from "./instagram/ids.ts";

export const collection = z.strictObject({
  collection_id: collectionId,
  name: z.string(),
  post_count: z.int().nonnegative(),
});
export type Collection = z.output<typeof collection>;

export const savedPost = z.strictObject({
  media_id: mediaId,
  url: z.url(),
  username: z.string(),
  full_name: z.string(),
  caption: z.string().nullable(),
  type: z.enum(["photo", "video", "reel", "carousel"]),
  posted_at: z.iso.datetime(),
  collection_ids: z.array(collectionId),
});
export type SavedPost = z.output<typeof savedPost>;

export const collectionsResult = z.strictObject({
  account_id: accountId,
  items: z.array(collection),
  has_more: z.boolean(),
});
export type CollectionsResult = z.output<typeof collectionsResult>;

const savedFields = {
  account_id: accountId,
  items: z.array(savedPost),
  unreadable_count: z.int().nonnegative(),
};
export const savedResult = z.discriminatedUnion("has_more", [
  z.strictObject({
    ...savedFields,
    next_cursor: z.string(),
    has_more: z.literal(true),
  }),
  z.strictObject({
    ...savedFields,
    next_cursor: z.null(),
    has_more: z.literal(false),
  }),
]);
export type SavedResult = z.output<typeof savedResult>;

const postOutcome = z.strictObject({
  media_id: mediaId,
  outcome: z.enum(["done", "refused", "unknown", "not_sent"]),
});
export type PostOutcome = z.output<typeof postOutcome>;

export const postsResult = z.strictObject({
  account_id: accountId,
  items: z.array(postOutcome),
  stopped_by: z.custom<ErrorCode>(isErrorCode).nullable(),
});
export type PostsResult = z.output<typeof postsResult>;

export type CollectionPostsResult = PostsResult & {
  collection_id: CollectionId;
};

export type CollectionResult = {
  account_id: string;
  collection_id: CollectionId;
  name: string;
};
