// What our service and a workspace's machine say to each other over the one stream between them, beside the
// channels' own bytes. The stream carries numbered channels (node/sandbox/mux.ts): channel 0 the questions below and
// their answers, every other one bytes between the service and one end of one agent's pair of boxes.
//
// Only the service asks. Each question has an `id`, which its answer repeats, and may be asked again, on the same
// stream or the next: the machine does a thing once. A stream that is cut says nothing about the machine, whose pairs
// run on, so `pairs` is the first question on every new one.

/** One agent's two boxes. A pair made again for the same agent has a higher `make`. */
export type PairName = { agent: string; make: number };

/**
 * The ends of a pair the service opens a channel to.
 *  - `driver`, `hands`: the program's driver and the command box's helper, on the messages of ./driver.ts and
 *    ./operation.ts.
 *  - `session`: the program itself. The service's first line is `Begin`, the machine's `Begun`; after a `joined`
 *    the channel carries the session's own lines (node/runner/host_link.ts), as a session host's socket does.
 *  - `guest`: one command of the service's own in the command box, for what it puts there before a program starts.
 *    The service's first line is `Run`, then the command's input to the channel's end; the machine's is `Ran`, then
 *    what the command wrote.
 */
export const ENDS = ["session", "driver", "hands", "guest"] as const;
export type End = (typeof ENDS)[number];
/** In the machine's own answer to a model question whose connection ended before any byte of the service's. */
export const UNANSWERED = "x-fleetd-unanswered";
/** What a pair opens a channel to the service for: one connection for model calls, one to fleetd's own tools, or one
 * connection or name of the workspace's private network. The last only after the service said it is on (`tailnet` below):
 * the machine's first line is `Asks`. */
export type Door = "model" | "node" | "tailnet";
/** `dial`: the service's first line is `Dialed`, then the connection's own bytes both ways. `name`: a lookup, `type` a DNS
 * type's number. The service sends the DNS answer whole and ends the channel. */
export type Asks = { dial: { host: string; port: number } } | { name: { name: string; type: number } };
/** How a dial went. */
export type Dialed = { error?: string };
/** What a channel is opened with: whose it is and where it goes. Only the service's can name an `End`. */
export type Target = PairName & { to: End | Door };

/** Makes the agent's pair. One that is there with this `make` is the answer; an older one of the agent is ended
 * first; a newer one refuses this. */
export type Make = PairName & {
  /** The coding program's name, as the driver's table has it. */
  program: string;
  /** The command box's memory, when it isn't the usual. */
  memoryMb?: number;
  /** The saved secrets, by name and value, to mask in what leaves the machine: held in the machine's memory only. */
  secrets?: Secret[];
  /** The name of the disk the command box's helper keeps its files under: a new one for every pair that starts empty. */
  disk: string;
  /** With `folder`: the lot of the record the folder is as of. */
  base?: number;
  /** The repository the agent's folder starts as. None: an empty folder. */
  folder?: Folder;
  /**
   * Where the agent's own folder shows in its two boxes, for one whose folder has a place of its own already (a
   * bot's): `<home>/<folder>/<name>`. None: the usual place. A path only: what shows there is always this agent's
   * folder, and one that isn't of that shape is refused.
   */
  work?: string;
};
export type Secret = [name: string, value: string];

/** A repository at a commit, for an agent's folder: what managed/repo asks, without the places. */
export type Folder = {
  /** "github.com/owner/name". */
  repo: string;
  /** The repositories the agent's bot has now. */
  may: string[];
  /** A full commit id. */
  commit: string;
  /** The branch the agent is on, made at the commit. None: a detached HEAD. */
  branch?: string;
  /** The branch the agent's work goes into, and where the host has it now. */
  into: { branch: string; commit: string };
  /** How the fetch signs in: pairs of git's config and the variables they read. Never written down. */
  signIn?: { config: [key: string, value: string][]; env: Record<string, string> };
};

export type Question = { id: number } & (
  /** Answer: every `PairName` that is there. With pauseModels, hold new model calls and retries for the next stream
   * and answer { pairs, modelsPaused: true }. Older machines still answer with the list alone. */
  | { ask: "pairs"; pauseModels?: boolean }
  /** Answer, once the pair is there: { folderMs }, how long getting its repository's folder took, or true when this made
   * none. When the folder can't be had the error has a `why`. */
  | ({ ask: "make" } & Make)
  /** Ends the pair and clears all of it. Answer: true, also when it wasn't there. */
  | ({ ask: "end" } & PairName)
  /** The secrets now, in place of the ones before. Answer: true. */
  | ({ ask: "secrets"; values: Secret[] } & PairName)
  /** The workspace's private network in the command box: on with the suffix of its names ("" without one), or off (null),
   * as every pair begins. Answer: true. A machine from before this says that it isn't asked that. */
  | ({ ask: "tailnet"; suffix: string | null } & PairName)
);
/** `why`: the bot hasn't the repository or the host refused the sign-in ("access"), the host hasn't the commit, the
 * host didn't answer, the machine's disk is full of what others use ("room"), or it can't fit there at all ("big"). */
export type Answer = { id: number } & Space & ({ ok: unknown } | { error: string; why?: "access" | "commit" | "host" | "room" | "big" });

/** Free MiB on the machine including reclaimable copies, zero if another agent won't fit. Absent on older
 * machines. `disk` gives the raw machine and agent sizes, filesystem use and allocated blocks in MiB. */
export type Space = { diskMb?: number; disk?: { sizeMb: number; agentMb: number; usedMb: number; freeMb: number; reposMb: number; agentsMb: number } };

/** The first line on a `session` channel: start this program unless one runs, or only join the one that does. */
export type Begin = { start: Program } | { join: true };
/** The answer: `host` is what the session's host registered. `none`: join, and no program runs. */
export type Begun = { joined: boolean; host: unknown } | { none: true } | { error: string };
/** A coding program's start, as the service prepared it: settings only, no sign-in of the agent's. */
export type Program = {
  sessionId: string;
  /** In the agent's working folder. */
  cwd: string;
  program: string;
  args: string[];
  env: Record<string, string>;
  transcript: string;
  /** Files of the program's own home, put there before it starts. */
  files: { path: string; text: string; mode?: number }[];
};

/** The first line on a `guest` channel. */
export type Run = { argv: string[]; cwd?: string; env?: Record<string, string>; timeoutMs?: number };
/** `code` null: a signal ended it. `cut`: it wrote more than is passed on. `err`: the end of what it wrote to stderr. */
export type Ran = { code: number | null; timedOut?: true; cut?: true; err: string };
