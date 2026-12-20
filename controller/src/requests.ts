import { ArmError, messageOf } from "./errors.ts";

// Moves and power changes asked for over HTTP, with how they ended. A repeated ID
// returns the first request, so retrying after a lost reply never moves twice.
export type Entry = {
  id: string;
  kind: string;
  /** What was asked for, in words. */
  request: string;
  state: "running" | "done" | "failed";
  at: number;
  result?: unknown;
  error?: { code: string; message: string; [detail: string]: unknown };
  moved?: string;
};
type Stored = {
  entry: Entry;
  asked: string;
  /** Settles once the arm has taken the request, or refused it. */
  accepted: Promise<void>;
  finished: Promise<void>;
};

const keep = 200;
const keepFor = 10 * 60_000; // Far longer than a request may wait to start.

export const explain = (error: unknown) => ({
  error: {
    code: error instanceof ArmError ? error.code : "uncertain",
    message: messageOf(error),
    ...(error instanceof ArmError ? error.details : {}),
  },
  moved: error instanceof ArmError ? error.moved : "unknown",
});

export class Requests {
  private readonly stored = new Map<string, Stored>();
  /** The request running now, or the last one. */
  latest: Entry | null = null;

  get(id: string) {
    return this.stored.get(id);
  }

  /**
   * Starts a request and returns it once the arm has taken it. A request refused
   * before that is forgotten, so the same ID can be sent again.
   */
  async start(
    { id, kind, request, asked }: { id: string; kind: string; request: string; asked: string },
    run: (accepted: () => void) => Promise<unknown>,
  ): Promise<Entry> {
    const known = this.stored.get(id);
    if (known && known.asked !== asked)
      throw new ArmError("conflict", "That id was used for another request.");
    if (known) {
      await known.accepted;
      return known.entry;
    }
    this.forgetOld();
    const entry: Entry = { id, kind, request, state: "running", at: Date.now() };
    const taken = Promise.withResolvers<void>();
    let accepted = false;
    const accept = () => {
      if (accepted) return;
      accepted = true;
      this.latest = entry;
      taken.resolve();
    };
    const finished = run(accept).then(
      (result) => {
        accept();
        entry.state = "done";
        entry.result = result;
      },
      (error) => {
        if (!accepted && error instanceof ArmError && error.moved === "no") {
          this.stored.delete(id);
          Object.assign(entry, { state: "failed" }, explain(error)); // Someone may be waiting for it.
          return taken.reject(error);
        }
        accept();
        Object.assign(entry, { state: "failed" }, explain(error));
      },
    );
    this.stored.set(id, { entry, asked, accepted: taken.promise, finished });
    await taken.promise;
    return entry;
  }

  private forgetOld() {
    for (const [id, { entry }] of this.stored) {
      if (this.stored.size < keep) return;
      if (entry.state !== "running" && Date.now() - entry.at > keepFor) this.stored.delete(id);
    }
  }
}
