import type { InstagramClient } from "../../src/instagram/client.ts";
import type { CollectionId, MediaId } from "../../src/instagram/ids.ts";
import { operations } from "../../src/instagram/operations.ts";
import type { Sessions } from "../../src/sessions.ts";

declare const sessions: Sessions;
declare const client: InstagramClient;
declare const signal: AbortSignal;
declare const media: MediaId;
declare const collection: CollectionId;
const { collections, savePost } = operations;
const post = { input: { media_id: media } };

sessions.run(signal, async ({ value }) => value.collections(signal));
// @ts-expect-error the path that repeats cannot send a mutation
sessions.run(signal, async ({ value }) => value.mutate(savePost, post, signal));
// @ts-expect-error a mutation is not a query
client.query(savePost, post, signal);

client.mutate(savePost, post, signal);
// @ts-expect-error a query is not a mutation
client.mutate(collections, { collection_types: ["MEDIA"], first: 50 }, signal);
// @ts-expect-error a collection ID is not a post ID
client.mutate(savePost, { input: { media_id: collection } }, signal);
