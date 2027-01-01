import { setTimeout as sleep } from "node:timers/promises";
import type { z } from "zod";
import { SafeError, type ErrorCode } from "./errors.ts";
import type { WriteOutcome } from "./instagram/client.ts";
import type { CollectionId, MediaId } from "./instagram/ids.ts";
import { operations, type Mutation } from "./instagram/operations.ts";
import type {
  CollectionPostsResult,
  CollectionResult,
  PostOutcome,
  PostsResult,
} from "./results.ts";
import type { Sessions } from "./sessions.ts";

export type Writer = {
  savePosts(media_ids: MediaId[], signal: AbortSignal): Promise<PostsResult>;
  unsavePosts(media_ids: MediaId[], signal: AbortSignal): Promise<PostsResult>;
  createCollection(
    name: string,
    signal: AbortSignal,
  ): Promise<CollectionResult>;
  renameCollection(
    collection_id: CollectionId,
    name: string,
    signal: AbortSignal,
  ): Promise<CollectionResult>;
  addToCollection(
    collection_id: CollectionId,
    media_ids: MediaId[],
    signal: AbortSignal,
  ): Promise<CollectionPostsResult>;
  removeFromCollection(
    collection_id: CollectionId,
    media_ids: MediaId[],
    signal: AbortSignal,
  ): Promise<CollectionPostsResult>;
  deleteCollection(
    collection_id: CollectionId,
    name: string,
    signal: AbortSignal,
  ): Promise<CollectionResult>;
};

const liveTiming = { spacingMs: 1_000, sendMs: 10_000, windowMs: 20_000 };
export type WriteTiming = typeof liveTiming;
export const writeDeadlineMs = liveTiming.windowMs + liveTiming.sendMs + 15_000;

type Sent<T> = WriteOutcome<T> | { kind: "not_sent"; code: "TIMEOUT" };
type Send = <V extends z.ZodType, R extends z.ZodType>(
  operation: Mutation<V, R>,
  variables: z.output<V>,
) => Promise<Sent<z.output<R>>>;
type Open = () => Promise<{ account_id: string; send: Send }>;

function confirmed<T>(sent: Sent<T>): T {
  if (sent.kind === "done") return sent.value;
  throw new SafeError(
    sent.kind === "unknown" ? "WRITE_OUTCOME_UNKNOWN" : sent.code,
  );
}

export function createWriter(
  sessions: Sessions,
  timing: WriteTiming = liveTiming,
): Writer {
  let lastTurn: Promise<unknown> = Promise.resolve();
  let nextSendAt = 0;

  function inTurn<T>(
    signal: AbortSignal,
    work: (open: Open) => Promise<T>,
  ): Promise<T> {
    const windowEnd = performance.now() + timing.windowMs;
    const open: Open = async () => {
      const session = await sessions.get(signal);
      return {
        account_id: session.accountId,
        async send(operation, variables) {
          await sleep(Math.max(0, nextSendAt - performance.now()), undefined, {
            signal,
          });
          if (performance.now() >= windowEnd)
            return { kind: "not_sent", code: "TIMEOUT" };
          const outcome = await session.value.mutate(
            operation,
            variables,
            AbortSignal.any([signal, AbortSignal.timeout(timing.sendMs)]),
          );
          nextSendAt = performance.now() + timing.spacingMs;
          if (outcome.kind !== "done" && outcome.code === "AUTH_REQUIRED")
            sessions.drop(session);
          return outcome;
        },
      };
    };
    const turn = lastTurn.then(() => work(open));
    lastTurn = turn.catch(() => {});
    return turn;
  }

  const eachPost = (
    media_ids: MediaId[],
    signal: AbortSignal,
    write: (send: Send, media_id: MediaId) => Promise<Sent<unknown>>,
  ): Promise<PostsResult> =>
    inTurn(signal, async (open) => {
      const { account_id, send } = await open();
      const items: PostOutcome[] = [];
      let stopped_by: ErrorCode | null = null;
      for (const media_id of media_ids) {
        if (stopped_by !== null) {
          items.push({ media_id, outcome: "not_sent" });
          continue;
        }
        const sent = await write(send, media_id);
        items.push({ media_id, outcome: sent.kind });
        if (sent.kind !== "done") stopped_by = sent.code;
      }
      return { account_id, items, stopped_by };
    });

  return {
    savePosts: (media_ids, signal) =>
      eachPost(media_ids, signal, (send, media_id) =>
        send(operations.savePost, { input: { media_id } }),
      ),
    unsavePosts: (media_ids, signal) =>
      eachPost(media_ids, signal, (send, media_id) =>
        send(operations.unsavePost, { input: { media_id } }),
      ),
    createCollection: (name, signal) =>
      inTurn(signal, async (open) => {
        const { account_id, send } = await open();
        const collection_id = confirmed(
          await send(operations.createCollection, {
            input: { name, added_media_ids: [] },
          }),
        );
        return { account_id, collection_id, name };
      }),
    renameCollection: (collection_id, name, signal) =>
      inTurn(signal, async (open) => {
        const { account_id, send } = await open();
        const answered = confirmed(
          await send(operations.renameCollection, {
            input: { collection_id, name },
          }),
        );
        if (answered !== name) throw new SafeError("WRITE_OUTCOME_UNKNOWN");
        return { account_id, collection_id, name };
      }),
    addToCollection: async (collection_id, media_ids, signal) => ({
      ...(await eachPost(media_ids, signal, (send, media_id) =>
        send(operations.addToCollection, {
          input: { collection_id, media_id },
        }),
      )),
      collection_id,
    }),
    removeFromCollection: async (collection_id, media_ids, signal) => ({
      ...(await eachPost(media_ids, signal, (send, media_id) =>
        send(operations.removeFromCollection, {
          input: { collection_id, media_id },
        }),
      )),
      collection_id,
    }),
    deleteCollection: (collection_id, name, signal) =>
      inTurn(signal, async (open) => {
        const { items } = await sessions.run(signal, ({ value }) =>
          value.collections(signal),
        );
        const target = items.find(
          (item) => item.collection_id === collection_id,
        );
        if (!target) throw new SafeError("COLLECTION_UNAVAILABLE");
        if (target.name !== name)
          throw new SafeError("COLLECTION_NAME_MISMATCH");
        const { account_id, send } = await open();
        confirmed(
          await send(operations.deleteCollection, { input: { collection_id } }),
        );
        return { account_id, collection_id, name };
      }),
  };
}
