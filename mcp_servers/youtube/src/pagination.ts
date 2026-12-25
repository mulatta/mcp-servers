import { SessionProvider, type Snapshot } from "./auth/session.ts";
import { SafeError } from "./errors.ts";
import { matches } from "./filter.ts";
import { stage, recordCache } from "./observability/trace.ts";
import {
  cursorKey,
  newCursor,
  type Cursor,
  type ListRequest,
} from "./request.ts";
import type { YoutubeClient } from "./youtube/client.ts";
import { resultEnvelope, type Result } from "./results.ts";
import type { ContinuationToken, Item, Page } from "./youtube/normalize.ts";

type State = {
  key: string;
  accountId: string;
  generation: number;
  created: number;
  buffer: Item[];
  seen: ReadonlySet<string>;
  continuation: ContinuationToken | null;
  result?: Result;
  pending?: Promise<Result>;
};

function takeUnseen(items: Item[], seen: Set<string>): Item[] {
  return items.filter((item) => {
    const id = "video_id" in item ? item.video_id : null;
    if (id === null) return true;
    if (seen.has(id)) return false;
    seen.add(id);
    return true;
  });
}

export class Paginator {
  private states = new Map<Cursor, State>();
  private now: () => number;
  private maxStates: number;
  private maxBytes: number;
  private sessions: SessionProvider<YoutubeClient>;
  constructor(
    sessions: SessionProvider<YoutubeClient>,
    options: { now?: () => number; maxStates?: number; maxBytes?: number } = {},
  ) {
    this.sessions = sessions;

    this.now = options.now ?? Date.now;
    this.maxStates = options.maxStates ?? 128;
    this.maxBytes = options.maxBytes ?? 16 * 1024 * 1024;
    sessions.onInvalidate(() => this.states.clear());
  }

  get usage() {
    let bytes = 0;
    for (const state of this.states.values())
      bytes += Buffer.byteLength(
        JSON.stringify([
          state.key,
          state.accountId,
          state.buffer,
          [...state.seen],
          state.continuation,
          state.result ?? null,
        ]),
      );
    return { states: this.states.size, bytes };
  }

  private trim() {
    for (const [cursor, state] of this.states)
      if (this.now() >= state.created + 300_000) this.states.delete(cursor);
    while (
      this.states.size > this.maxStates ||
      this.usage.bytes > this.maxBytes
    ) {
      const oldest = this.states.keys().next().value;
      if (!oldest) break;
      this.states.delete(oldest);
    }
  }

  async read(request: ListRequest, signal: AbortSignal): Promise<Result> {
    return stage("pagination", () => this.readPage(request, signal));
  }

  private async fetch(
    request: ListRequest,
    snapshot: Snapshot<YoutubeClient>,
    signal: AbortSignal,
    seen: Set<string>,
    continuation?: ContinuationToken,
  ): Promise<Page> {
    const page = await snapshot.value.page(
      request.source,
      signal,
      continuation,
    );
    // YouTube repeats videos on later pages of a channel search.
    if (request.source.kind === "channel_search")
      return { ...page, items: takeUnseen(page.items, seen) };
    const filter = "filter" in request ? request.filter : null;
    return filter
      ? { ...page, items: page.items.filter((item) => matches(filter, item)) }
      : page;
  }

  private async readPage(
    request: ListRequest,
    signal: AbortSignal,
  ): Promise<Result> {
    const started = this.now();
    signal.throwIfAborted();
    this.sessions.assertAccountUnchanged();
    this.trim();
    const key = cursorKey(request);
    const given = request.cursor;
    let state: State | undefined;
    if (given) {
      state = this.states.get(given);
      if (!state) throw new SafeError("CURSOR_EXPIRED");
      if (state.key !== key) throw new SafeError("CURSOR_INVALID");
      this.states.delete(given);
      this.states.set(given, state);
    }
    return this.sessions.run(signal, !!given, async (snapshot) => {
      for (const [cursor, saved] of this.states)
        if (
          saved.generation !== snapshot.generation ||
          saved.accountId !== snapshot.accountId
        )
          this.states.delete(cursor);
      if (state) {
        if (
          state.generation !== snapshot.generation ||
          state.accountId !== snapshot.accountId ||
          this.states.get(given!) !== state ||
          this.now() >= state.created + 300_000
        )
          throw new SafeError("CURSOR_EXPIRED");
        if (state.result) {
          recordCache("page_cache", "replay");
          return structuredClone(state.result);
        }
        recordCache(
          "page_cache",
          state.pending
            ? "shared"
            : state.buffer.length >= request.limit || !state.continuation
              ? "buffer"
              : "miss",
        );
        if (!state.pending) {
          state.pending = this.compute(
            request,
            started,
            key,
            snapshot,
            signal,
            state.buffer,
            new Set(state.seen),
            state.continuation,
          )
            .then((result) => {
              state.result = result;
              state.buffer = [];
              state.seen = new Set();
              state.continuation = null;
              delete state.pending;
              this.trim();
              return result;
            })
            .catch((error) => {
              delete state.pending;
              throw error;
            });
        }
        return structuredClone(await state.pending);
      }
      recordCache("page_cache", "miss");
      const seen = new Set<string>();
      const page = await this.fetch(request, snapshot, signal, seen);
      return this.compute(
        request,
        started,
        key,
        snapshot,
        signal,
        page.items,
        seen,
        page.continuation,
      );
    });
  }

  private async compute(
    request: ListRequest,
    started: number,
    key: string,
    snapshot: Snapshot<YoutubeClient>,
    signal: AbortSignal,
    original: Item[],
    seen: Set<string>,
    initialContinuation: ContinuationToken | null,
  ): Promise<Result> {
    let buffer = [...original],
      continuation = initialContinuation;
    const filtering = "filter" in request && request.filter !== null;
    // Avoid unbounded traversal through empty or filtered upstream pages.
    for (
      let extra = 0;
      buffer.length < request.limit &&
      continuation &&
      (filtering
        ? (extra === 0 && request.cursor !== null) ||
          this.now() - started < 15_000
        : extra < 3);
      extra++
    ) {
      signal.throwIfAborted();
      if (!this.sessions.isCurrent(snapshot))
        throw new SafeError("CURSOR_EXPIRED");
      const page = await this.fetch(
        request,
        snapshot,
        signal,
        seen,
        continuation,
      );
      buffer.push(...page.items);
      continuation = page.continuation;
    }
    signal.throwIfAborted();
    if (!this.sessions.isCurrent(snapshot))
      throw new SafeError("CURSOR_EXPIRED");
    const items = buffer.slice(0, request.limit),
      rest = buffer.slice(request.limit);
    let cursor: Cursor | null = null;
    if (rest.length || continuation) {
      cursor = newCursor();
      this.states.set(cursor, {
        key,
        accountId: snapshot.accountId,
        generation: snapshot.generation,
        created: this.now(),
        buffer: rest,
        seen,
        continuation,
      });
      this.trim();
      if (!this.states.has(cursor)) throw new SafeError("CURSOR_EXPIRED");
    }
    return resultEnvelope(request.tool, snapshot.accountId, items, cursor);
  }
}
