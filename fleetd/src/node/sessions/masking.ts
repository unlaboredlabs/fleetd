// Masking a long conversation reads, searches and writes hundreds of MB: on the node's own thread every session waited
// for it, up to seconds after one of them ended. A thread of its own does it (./mask-worker.ts), started with the first.
import type { Answer, MaskJob, MaskReply, SavedJob } from "./mask-worker.ts";

/** As ./disk.ts finds its own. */
const WORKER = Bun.main.startsWith("/$bunfs/") ? "./src/node/sessions/mask-worker.ts" : new URL("./mask-worker.ts", import.meta.url).href;

export class Masking {
  #worker: Worker | undefined;
  #last = 0;
  readonly #asked = new Map<number, { resolve: (answer: Answer) => void; reject: (error: Error) => void }>();

  run(job: MaskJob | SavedJob): Promise<Answer> {
    return new Promise((resolve, reject) => {
      const worker = (this.#worker ??= this.#start());
      worker.ref();
      this.#asked.set(++this.#last, { resolve, reject });
      worker.postMessage({ id: this.#last, job });
    });
  }

  stop(why = "the node is stopping"): void {
    this.#worker?.terminate();
    this.#worker = undefined;
    for (const { reject } of this.#asked.values()) reject(new Error(`a conversation was not gone through: ${why}`));
    this.#asked.clear();
  }

  #start(): Worker {
    const worker = new Worker(WORKER);
    worker.onmessage = ({ data }: MessageEvent<MaskReply>) => {
      const asked = this.#asked.get(data.id);
      this.#asked.delete(data.id);
      if (!this.#asked.size) worker.unref();
      if ("error" in data) asked?.reject(new Error(data.error));
      else asked?.resolve(data);
    };
    worker.onerror = (event) => this.stop(event.message);
    return worker;
  }
}
