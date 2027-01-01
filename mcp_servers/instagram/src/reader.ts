import {
  decodeCursor,
  encodeCursor,
  type SavedScope,
} from "./instagram/ids.ts";
import type { CollectionsResult, SavedResult } from "./results.ts";
import type { Sessions } from "./sessions.ts";

export type Reader = {
  collections(signal: AbortSignal): Promise<CollectionsResult>;
  saved(
    request: { scope: SavedScope; cursor: string | undefined },
    signal: AbortSignal,
  ): Promise<SavedResult>;
};

export function createReader(sessions: Sessions): Reader {
  return {
    collections: (signal) =>
      sessions.run(signal, async ({ accountId, value }) => ({
        account_id: accountId,
        ...(await value.collections(signal)),
      })),
    async saved({ scope, cursor }, signal) {
      const maxId = cursor === undefined ? null : decodeCursor(cursor, scope);
      return sessions.run(signal, async ({ accountId, value }, refreshed) => {
        const page = await value.saved(scope, maxId, signal, refreshed);
        const { posts, unreadable_count } = page.items;
        const result = {
          account_id: accountId,
          items:
            scope.kind === "uncategorized"
              ? posts.filter((post) => post.collection_ids.length === 0)
              : posts,
          unreadable_count,
        };
        return page.more_available
          ? {
              ...result,
              next_cursor: encodeCursor(scope, page.next_max_id),
              has_more: true,
            }
          : { ...result, next_cursor: null, has_more: false };
      });
    },
  };
}
