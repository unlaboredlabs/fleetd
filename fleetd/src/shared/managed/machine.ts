// What our service and a workspace's machine say to each other over the one stream between them, beside the
// channels' own bytes. The stream carries numbered channels (node/sandbox/mux.ts): channel 0 the questions below and
// their answers, every other one bytes between the service and one end of one agent's pair of boxes.
//
// Only the service asks. Each question has an `id`, which its answer repeats, and may be asked again, on the same
// stream or the next: the machine does a thing once. A stream that is cut says nothing about the machine, whose pairs
// run on, so `pairs` is the first question on every new one.

/** One agent's two boxes. A pair made again for the same agent has a higher `make`. */
export type PairName = { agent: string; make: number };

/** The ends of a pair the service opens a channel to: the program's session, its driver, the command box's helper. */
export const ENDS = ["session", "driver", "hands"] as const;
export type End = (typeof ENDS)[number];
/** What a pair opens a channel to the service for: one connection for model calls, or one to fleetd's own tools. */
export type Door = "model" | "node";
/** What a channel is opened with: whose it is and where it goes. Only the service's can name an `End`. */
export type Target = PairName & { to: End | Door };

/** Makes the agent's pair. One that is there with this `make` is the answer; an older one of the agent is ended
 * first; a newer one refuses this. */
export type Make = PairName & {
  /** The coding program's name, as the driver's table has it. */
  program: string;
  /** The command box's memory, when it isn't the usual. */
  memoryMb?: number;
  /** The values of the saved secrets, to mask in what leaves the machine: held in the machine's memory only. */
  secrets?: string[];
};

export type Question = { id: number } & (
  /** Answer: every `PairName` that is there. */
  | { ask: "pairs" }
  /** Answer: true once the pair is there. */
  | ({ ask: "make" } & Make)
  /** Ends the pair and clears all of it. Answer: true, also when it wasn't there. */
  | ({ ask: "end" } & PairName)
  /** The secrets' values now, in place of the ones before. Answer: true. */
  | ({ ask: "secrets"; values: string[] } & PairName)
);
export type Answer = { id: number; ok: unknown } | { id: number; error: string };
