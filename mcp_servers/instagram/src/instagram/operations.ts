import { z } from "zod";
import type { Collection } from "../results.ts";
import { collectionId } from "./ids.ts";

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

export type Operation<V extends z.ZodType, R extends z.ZodType> = {
  name: string;
  doc_id: string;
  variables: V;
  response: R;
};

export const operations = {
  collections: {
    name: "PolarisProfileSavedTabContentQuery",
    doc_id: "27584326974521636",
    variables: firstCollections,
    response: collectionsPage,
  },
  moreCollections: {
    name: "PolarisProfileSavedTabContentQuery_connection",
    doc_id: "27959320833754327",
    variables: firstCollections.extend({ after: z.string().min(1) }),
    response: collectionsPage,
  },
} satisfies Record<string, Operation<z.ZodType, z.ZodType>>;
