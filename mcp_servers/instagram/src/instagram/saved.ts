import { z } from "zod";
import type { SavedPost } from "../results.ts";
import { collectionId, mediaId } from "./ids.ts";

const types = { 1: "photo", 2: "video", 8: "carousel" } as const;

const savedPost = z
  .object({
    id: z
      .string()
      .regex(/^[0-9]+_[0-9]+$/)
      .transform((id) => id.slice(0, id.indexOf("_")))
      .pipe(mediaId),
    code: z.string().regex(/^[A-Za-z0-9_-]+$/),
    media_type: z.literal([1, 2, 8]),
    product_type: z.string().nullish(),
    taken_at: z.int().min(0).max(253_402_300_799),
    caption: z.object({ text: z.string() }).nullable(),
    user: z.object({ username: z.string(), full_name: z.string() }),
    saved_collection_ids: z.array(collectionId),
  })
  .transform((media): SavedPost => {
    const reel = media.product_type === "clips";
    return {
      media_id: media.id,
      url: `https://www.instagram.com/${reel ? "reel" : "p"}/${media.code}/`,
      username: media.user.username,
      full_name: media.user.full_name,
      caption: media.caption?.text ?? null,
      type: reel ? "reel" : types[media.media_type],
      posted_at: new Date(media.taken_at * 1000).toISOString(),
      collection_ids: media.saved_collection_ids,
    };
  });

const readable = z.object({ media: savedPost });

const page = {
  status: z.literal("ok"),
  items: z
    .array(z.unknown())
    .transform((items) => {
      const posts = items.flatMap((item) => {
        const parsed = readable.safeParse(item);
        return parsed.success ? [parsed.data.media] : [];
      });
      return { posts, unreadable_count: items.length - posts.length };
    })
    .refine(
      ({ posts, unreadable_count }) =>
        posts.length > 0 || unreadable_count === 0,
    ),
};

export const savedPage = z.discriminatedUnion("more_available", [
  z.object({
    ...page,
    more_available: z.literal(true),
    next_max_id: z.string().min(1),
  }),
  z.object({ ...page, more_available: z.literal(false) }),
]);
export type SavedPage = z.output<typeof savedPage>;
