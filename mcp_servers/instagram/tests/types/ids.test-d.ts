import type {
  CollectionId,
  MediaId,
  SavedScope,
} from "../../src/instagram/ids.ts";

declare const media: MediaId;
declare const collection: CollectionId;
declare function readCollection(id: CollectionId): void;
declare function readPost(id: MediaId): void;

readCollection(collection);
readPost(media);
// @ts-expect-error a post ID is not a collection ID
readCollection(media);
// @ts-expect-error a collection ID is not a post ID
readPost(collection);
// @ts-expect-error a plain string has not been checked
readCollection("17000000000000001");

const scopes: SavedScope[] = [
  { kind: "all" },
  { kind: "uncategorized" },
  { kind: "collection", collection_id: collection },
  // @ts-expect-error only a collection scope names a collection
  { kind: "all", collection_id: collection },
  // @ts-expect-error a collection scope takes a collection ID
  { kind: "collection", collection_id: media },
];
void scopes;
