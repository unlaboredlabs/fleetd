// Crash at any step of a session copy's restore (#2468): a moved lead's copy staged on the node piece by piece
// (`session_restore`), then put where claude reads the new session by its launch (`restore`), the session stored. The
// node dies at its k-th write, for every k of the run (a file write torn part way, a remove not done, the store's
// commit not made), starts again, and the sender sends again what wasn't answered, as it does. The end must be what
// the run without a crash leaves: the whole copy where claude reads it, rehomed, the session stored, nothing staged
// left, and no piece sent again refused.
import { afterAll, afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import fc from "fast-check";
import { copyWrites, dropStaged, placeRestored, stagedPath, stagePiece, staged } from "../../src/node/sessions/copy.ts";
import { NodeStore } from "../../src/node/sessions/store.ts";
import { rehomeTranscript } from "../../src/shared/session_copy.ts";
import { tempHome } from "../helpers.ts";
import { Crashed } from "./crash-db.ts";
import { checkAsync } from "./fc.ts";

const ID = "lead-moved";
const OLD = "lead-before";
const original = { ...copyWrites };
afterEach(() => Object.assign(copyWrites, original));

/** The node's writes, the k-th crashing: a file write lands its first `torn` share of bytes, anything else none. */
class Faults {
  writes = 0;
  constructor(
    readonly at: number | undefined,
    readonly torn: number,
  ) {}

  /** Whether this write crashes. */
  next(): boolean {
    this.writes += 1;
    return this.writes === this.at;
  }

  install(): void {
    copyWrites.writeFileSync = ((path: string, data: Uint8Array | string, o?: object) => {
      if (this.next()) {
        original.writeFileSync(path, this.part(data), o);
        throw new Crashed();
      }
      original.writeFileSync(path, data, o);
    }) as typeof copyWrites.writeFileSync;
    copyWrites.appendFileSync = ((path: string, data: Uint8Array | string, o?: object) => {
      if (this.next()) {
        original.appendFileSync(path, this.part(data), o);
        throw new Crashed();
      }
      original.appendFileSync(path, data, o);
    }) as typeof copyWrites.appendFileSync;
    copyWrites.rmSync = ((path: string, o?: object) => {
      if (this.next()) throw new Crashed();
      original.rmSync(path, o);
    }) as typeof copyWrites.rmSync;
  }

  private part(data: Uint8Array | string): Uint8Array {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    return bytes.subarray(0, Math.floor(bytes.length * this.torn));
  }
}

/**
 * The node's store, one for the whole test: its commit is one SQLite transaction, so a node that dies before it finds
 * the store as it was, and one that dies after finds it made. Opened once and emptied for each run, as opening one
 * costs a test more than a run does.
 */
const scratch = tempHome();
const store = await NodeStore.open(join(scratch.dir, "sessions.sqlite"));
// Let the initial background scan finish so no run sees an entry left in the file by an earlier one.
await store.sessionIds();
afterAll(async () => {
  await store.close();
  scratch.done();
});
let runs = 0;

/** A node on a home of its own: the restore's calls as sessions/index.ts answers them, over its real copy.ts. */
class Node {
  readonly home: string;
  readonly file: string;
  readonly store = store;
  constructor(readonly faults: Faults) {
    this.home = join(scratch.dir, `run-${++runs}`, "node");
    mkdirSync(this.home, { recursive: true });
    this.file = join(scratch.dir, `run-${runs}`, "claude", "projects", "srv-shop", `${ID}.jsonl`);
    store.forgetSessions("p1", [ID]);
  }

  /** The process died: it starts again on what its files hold (and the store, on what it committed). */
  restart(): void {}

  /** `session_restore` (SessionService.handle). */
  restore(offset: number, data: Uint8Array): void {
    if (this.store.session(ID)) throw new Error(`session ${ID} has started`);
    stagePiece(this.home, ID, offset, data, 0);
  }

  /** A launch with `restore` (SessionService.#launch): a stored session is launched; else the staged copy goes where
   * claude reads it, then the session is stored. The store's commit is a write the node can die at. */
  launch(): void {
    const home = this.home;
    if (this.store.session(ID)) return dropStaged(home, ID);
    if (!staged(home, ID)) throw new Error(`no copy of a session is staged for ${ID}`);
    if (!placeRestored(home, ID, this.file)) throw new Error(`the copy staged for ${ID} can't be put where claude reads it`);
    if (this.faults.next()) throw new Crashed();
    this.store.commit({ summary: { sessionId: ID, projectId: "p1" }, local: {} } as never, [], false);
    dropStaged(home, ID);
  }

  /** What the run left: what claude reads, whether the session is stored, what is still staged. */
  end() {
    const home = this.home;
    return {
      claude: existsSync(this.file) ? readFileSync(this.file, "utf8") : undefined,
      stored: this.store.session(ID) !== undefined,
      staged: existsSync(stagedPath(home, ID)),
    };
  }

  done(): void {
    rmSync(join(this.home, ".."), { recursive: true, force: true });
  }
}

/** The sender: each piece in order, then the launch; what a crash cut is sent again once the node is back. */
function restoreRun(pieces: { offset: number; data: Uint8Array }[], faults: Faults) {
  const node = new Node(faults);
  faults.install();
  try {
    const call = (fn: () => void) => {
      for (;;) {
        try {
          return fn();
        } catch (error) {
          if (!(error instanceof Crashed)) throw error;
          node.restart();
        }
      }
    };
    for (const p of pieces) call(() => node.restore(p.offset, p.data));
    call(() => node.launch());
    return { end: node.end(), writes: faults.writes };
  } finally {
    Object.assign(copyWrites, original);
    node.done();
  }
}

/** A session's transcript as claude writes it: a line per record, each naming the session it was written in. */
const transcript = fc
  .array(fc.record({ type: fc.constantFrom("user", "assistant"), text: fc.string({ maxLength: 40, unit: "binary" }) }), { minLength: 1, maxLength: 6 })
  .map((records) => new TextEncoder().encode(records.map((r, i) => `${JSON.stringify({ ...r, uuid: `u${i}`, sessionId: OLD })}\n`).join("")));

/** The copy cut into pieces at the given places (bytes, not characters: a piece can end mid-character). */
const cut = (bytes: Uint8Array, at: number[]) => {
  const ends = [...new Set(at.map((n) => n % bytes.length).filter((n) => n > 0)), bytes.length].sort((a, b) => a - b);
  let start = 0;
  return ends.map((end) => {
    const piece = { offset: start, data: bytes.subarray(start, end) };
    start = end;
    return piece;
  });
};

export const copyCase = fc.record({ bytes: transcript, at: fc.array(fc.nat(), { maxLength: 4 }), torn: fc.double({ min: 0, max: 1, maxExcluded: true, noNaN: true }) });

/** Runs the restore once whole, then once crashing at each of its writes: each must end as the whole run did. */
export function crashEveryWrite(c: { bytes: Uint8Array; at: number[]; torn: number }): number {
  const pieces = cut(c.bytes, c.at);
  const whole = restoreRun(pieces, new Faults(undefined, c.torn));
  expect(whole.end).toEqual({ claude: rehomeTranscript(new TextDecoder().decode(c.bytes), ID), stored: true, staged: false });
  for (let k = 1; k <= whole.writes; k++) {
    let end: unknown;
    try {
      end = restoreRun(pieces, new Faults(k, c.torn)).end;
    } catch (error) {
      throw new Error(`crashed at write ${k} of ${whole.writes}, the run was refused: ${(error as Error).message}`);
    }
    if (!Bun.deepEquals(end, whole.end)) throw new Error(`crashed at write ${k} of ${whole.writes}, it ended ${JSON.stringify(end)}`);
  }
  return whole.writes;
}

test("a session copy's restore that crashes at any write ends as one that didn't", async () => {
  await checkAsync(
    fc.asyncProperty(copyCase, async (c) => void crashEveryWrite(c)),
    { runs: 1, includeErrorInReport: true },
  );
}, 10 * 60_000);

// Its counterexamples, each failing before the fix beside it.
const LINE = new TextEncoder().encode(`${JSON.stringify({ type: "user", text: "", uuid: "u0", sessionId: OLD })}\n`);

test("a launch that dies storing its session finds the copy still staged when it comes again", () => {
  // The launch let the staged copy go before it stored the session: the launch sent again was refused, nothing staged.
  crashEveryWrite({ bytes: LINE, at: [], torn: 0 });
});

test("a piece sent again after the node died appending it finishes the append", () => {
  // The staged copy held the piece's first byte past its offset: the piece sent again was refused.
  crashEveryWrite({ bytes: LINE, at: [1], torn: 0.015873015873015872 });
});
