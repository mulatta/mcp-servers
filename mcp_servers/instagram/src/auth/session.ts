import { SafeError } from "../errors.ts";
import {
  stage,
  createRefresh,
  linkRefresh,
  recordAuthCache,
  type RefreshTrace,
} from "../observability/trace.ts";

type Snapshot<T> = {
  accountId: string;
  value: T;
  expiresAt: number;
};
type Flight<T> = {
  controller: AbortController;
  promise: Promise<Snapshot<T>>;
  waiters: number;
  trace: RefreshTrace | undefined;
};

export class SessionProvider<Repeatable, T extends Repeatable> {
  private snapshot: Snapshot<T> | undefined;
  private pinned: string | undefined;
  private changed = false;
  private flight: Flight<T> | undefined;
  private load: (
    signal: AbortSignal,
  ) => Promise<{ accountId: string; value: T }>;
  constructor(
    load: (signal: AbortSignal) => Promise<{ accountId: string; value: T }>,
  ) {
    this.load = load;
  }

  private assertAccountUnchanged() {
    if (this.changed) throw new SafeError("ACCOUNT_CHANGED");
  }

  async get(signal: AbortSignal): Promise<Snapshot<T>> {
    return stage("auth.wait", () => this.acquire(signal));
  }

  private async acquire(signal: AbortSignal): Promise<Snapshot<T>> {
    signal.throwIfAborted();
    this.assertAccountUnchanged();
    if (this.snapshot && Date.now() < this.snapshot.expiresAt) {
      recordAuthCache("hit");
      return this.snapshot;
    }
    recordAuthCache(this.flight ? "shared" : "miss");
    if (!this.flight) {
      const controller = new AbortController();
      const started = Date.now();
      const flight: Flight<T> = {
        controller,
        waiters: 0,
        trace: createRefresh(),
        promise: Promise.resolve()
          .then(() => {
            const acquire = async () => {
              controller.signal.throwIfAborted();
              const loaded = await this.load(controller.signal);
              controller.signal.throwIfAborted();
              if (this.pinned && this.pinned !== loaded.accountId) {
                this.changed = true;
                throw new SafeError("ACCOUNT_CHANGED");
              }
              this.pinned = loaded.accountId;
              const snapshot = { ...loaded, expiresAt: started + 300_000 };
              this.snapshot = snapshot;
              return snapshot;
            };
            return flight.trace
              ? flight.trace.run(acquire, controller.signal)
              : acquire();
          })
          .finally(() => {
            if (this.flight === flight) this.flight = undefined;
          }),
      };
      this.flight = flight;
    }
    const flight = this.flight;
    const unlink = linkRefresh(flight.trace);
    flight.waiters++;
    return new Promise((resolve, reject) => {
      let done = false;
      const finish = () => {
        if (done) return false;
        done = true;
        unlink();
        signal.removeEventListener("abort", abort);
        if (--flight.waiters === 0) {
          flight.controller.abort();
          if (this.flight === flight) this.flight = undefined;
        }
        return true;
      };
      const abort = () => {
        if (finish()) reject(new SafeError("UPSTREAM_UNAVAILABLE"));
      };
      signal.addEventListener("abort", abort, { once: true });
      flight.promise.then(
        (value) => {
          if (finish()) resolve(value);
        },
        (error) => {
          if (finish()) reject(error);
        },
      );
      if (signal.aborted) abort();
    });
  }

  drop(snapshot: Snapshot<T>) {
    if (this.snapshot === snapshot) this.snapshot = undefined;
  }

  async run<R>(
    signal: AbortSignal,
    read: (snapshot: Snapshot<Repeatable>, refreshed: boolean) => Promise<R>,
  ): Promise<R> {
    const snapshot = await this.get(signal);
    let result: R;
    try {
      result = await read(snapshot, false);
    } catch (error) {
      if (!(error instanceof SafeError) || error.code !== "AUTH_REQUIRED")
        throw error;
      this.drop(snapshot);
      result = await read(await this.get(signal), true);
    }
    this.assertAccountUnchanged();
    return result;
  }
}
