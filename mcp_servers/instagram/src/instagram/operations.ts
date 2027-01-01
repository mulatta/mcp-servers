import { z } from "zod";
import type { Collection } from "../results.ts";
import { collectionId, mediaId } from "./ids.ts";

const collectionsPage = z
  .object({
    data: z.object({
      viewer: z.object({
        collections_unified_with_auto_collections: z.object({
          edges: z.array(
            z.object({
              node: z
                .object({
                  collection_id: collectionId,
                  collection_name: z.string(),
                  collection_media_count: z.int().nonnegative(),
                })
                .transform((node): Collection => ({
                  collection_id: node.collection_id,
                  name: node.collection_name,
                  post_count: node.collection_media_count,
                })),
            }),
          ),
          page_info: z.discriminatedUnion("has_next_page", [
            z.object({
              has_next_page: z.literal(true),
              end_cursor: z.string().min(1),
            }),
            z.object({ has_next_page: z.literal(false) }),
          ]),
        }),
      }),
    }),
  })
  .transform(
    ({ data }) => data.viewer.collections_unified_with_auto_collections,
  );

const firstCollections = z.strictObject({
  collection_types: z.tuple([z.literal("MEDIA")]),
  first: z.literal(50),
});

const onePost = z.strictObject({
  input: z.strictObject({ media_id: mediaId }),
});
const identified = z.object({
  id: z.union([z.string().min(1), z.number()]),
});

export type Operation<
  K extends "query" | "mutation",
  V extends z.ZodType,
  R extends z.ZodType,
> = {
  kind: K;
  name: string;
  doc_id: string;
  variables: V;
  response: R;
};
export type Query<V extends z.ZodType, R extends z.ZodType> = Operation<
  "query",
  V,
  R
>;
export type Mutation<V extends z.ZodType, R extends z.ZodType> = Operation<
  "mutation",
  V,
  R
>;

export const operations = {
  collections: {
    kind: "query",
    name: "PolarisProfileSavedTabContentQuery",
    doc_id: "27584326974521636",
    variables: firstCollections,
    response: collectionsPage,
  },
  moreCollections: {
    kind: "query",
    name: "PolarisProfileSavedTabContentQuery_connection",
    doc_id: "27959320833754327",
    variables: firstCollections.extend({ after: z.string().min(1) }),
    response: collectionsPage,
  },
  savePost: {
    kind: "mutation",
    name: "PolarisAPISavePostMutation",
    doc_id: "27326721586982367",
    variables: onePost,
    response: z.object({
      data: z.object({ xig_media_save: z.object({ media: identified }) }),
    }),
  },
  unsavePost: {
    kind: "mutation",
    name: "PolarisAPIUnsavePostMutation",
    doc_id: "27203919972607144",
    variables: onePost,
    response: z.object({
      data: z.object({ xig_media_unsave: z.object({ media: identified }) }),
    }),
  },
} satisfies Record<
  string,
  Operation<"query" | "mutation", z.ZodType, z.ZodType>
>;
