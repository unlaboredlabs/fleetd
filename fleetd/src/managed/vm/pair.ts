// A pair of boxes, as every part that names one sees it: the coding program's box and the command box of one agent,
// inside its workspace's machine. Types and constants only, so anything may import this: the machine's own code
// that makes pairs is ./guest/pairs.ts.
//
// What the two boxes share is the agent's working folder and /tmp, and nothing else. Both run as one plain user,
// the same in every box of the machine: the walls between boxes and between agents are namespaces (files,
// processes, network), groups with limits and the guards on what may be started and asked of the kernel, not the
// user, so one copy of a repository can lie under every agent's folder without a second owner.

import { HOME } from "../../shared/managed/files.ts";

/** The one user of every box. The machine's own programs are root, which no box can become. */
export const BOX_USER = { uid: 1000, gid: 1000 } as const;
/** HOME in both boxes: the program's own folder in its box, the command box's home in the other. */
export const HOME_IN_BOX = HOME;
/** Where an agent's working folder shows in both boxes, unless its pair names another place. */
export const workInBox = (agent: string): string => `${HOME_IN_BOX}/work/${agent}`;
/** What a process in a box needs of an environment to find its way: whoever starts one adds its own to these. */
export const BOX_ENV = {
  PATH: "/usr/local/bin:/usr/bin",
  HOME: HOME_IN_BOX,
  USER: "fleetd",
  LOGNAME: "fleetd",
  SHELL: "/usr/bin/bash",
  LANG: "C.UTF-8",
} as const;
/** Where a command's kept output shows, read-only, in both boxes. */
export const OUTPUT_IN_BOX = "/output";
/** Where a program finds its own files, and where the command box sees them (read-only). */
export const PROGRAM_IN_BOX = "/program";
/** fleetd's own program in every command box, read-only: what an agent's fleetd tools and git's hooks start. */
export const TOOLS_IN_BOX = "/fleetd-tools";
export const FLEETD_IN_BOX = `${TOOLS_IN_BOX}/fleetd`;
/** The model door: where the program box sends its model calls. It leads to `doors.model` and nowhere else. */
export const MODEL_PORT = 8080;
export const MODEL_URL = `http://127.0.0.1:${MODEL_PORT}`;
/**
 * The web door, for a program that fetches pages itself: what its row gives it as its proxy for https, and nothing
 * else gets. It leads out through that agent's command box, to what that box may reach and no more
 * (./guest/web.ts).
 */
export const WEB_PORT = 8081;
export const WEB_URL = `http://127.0.0.1:${WEB_PORT}`;
/** What a row with `web` gives its program, and nothing else gets: https goes to the web door, the model door stays direct. */
export const WEB_ENV = { HTTPS_PROXY: WEB_URL, NO_PROXY: "127.0.0.1,localhost" };

/** A coding program, as its box needs to know it. The table of programs is the driver's. */
export type Program = {
  name: string;
  /** The folder in the machine that holds the program: root's, shown read-only at /program. */
  files: string;
  /** The file in it that is started: the only one of the program's own that can be, once per start. */
  start: string;
  /**
   * Files in it the program may start again itself. They must be static: the loader is in reach of a start only
   * while it happens, so a program that needs the loader can't be started from inside the box at all.
   */
  keeps: string[];
  /** Folders below the program's home shown read-only in the command box, at the same path. */
  shares: string[];
  /** Folders in the shared /tmp that are the program's alone: the command box sees an empty one in their place. */
  own: string[];
  /** A port on its box's own loopback where the program itself listens for the machine: `doors.served` leads there. */
  serves?: number;
  /** Whether the program fetches web pages itself: its pair then has the web door. Without it there is none. */
  web?: boolean;
  memoryMb: number;
  processes: number;
};

/** A box's limits: all its processes together. */
export type Limits = { memoryMb: number; processes: number; cpus?: number };

/** One agent's folders, as the machine's own programs reach them (no box sees these paths). */
export type Files = {
  /** An empty folder on the agent's disk for what it writes over a shared copy of a repository. */
  layer: string;
  /** The folder all below but `private` lie in, on one mount, so a file moves between them by a rename. */
  dir: string;
  /** The working folder: the one thing both boxes share, with /tmp. */
  work: string;
  /** The helper's own, beside the working folder: no box sees it. */
  state: string;
  /** The command box's home. */
  home: string;
  /** Kept output of commands: both boxes read it, neither writes it. */
  output: string;
  /** The program's home: its conversation and settings. Only the program box sees it. */
  private: string;
  /** The /tmp both boxes share. */
  tmp: string;
};

/** Where in a box a process starts. */
export type Where = {
  /** Program box only. A second one-shot launch from a verified directory of the machine's own. */
  helper?: { files: string; start: string };
  /** Default: the working folder. */
  cwd?: string;
  /** Command box only: a group below the box's (made by the caller), to end and to measure this process alone. */
  cgroup?: string;
  /** The input given is a terminal: the process gets a session of its own with it as its terminal. */
  tty?: boolean;
};

type Box = {
  /** The box's group: its limits are set here. */
  cgroup: string;
  /** Whether a process started with `command` runs in the box. */
  alive(): boolean;
  /** Resolves once none does (at once if none did): also when the kernel ended them for the box's memory. */
  gone(): Promise<void>;
  /** Ends every process started in the box. The box itself stays, and takes a new start. */
  stop(): Promise<void>;
};

/**
 * `command` gives the words that start a process in the box when spawned from the machine. The environment, the
 * input and the outputs of that spawn are the process's, unchanged (so no value of the environment is ever on a
 * command line), and it ends with the process's exit code, or 128 + n when signal n ended it.
 */
export type ProgramBox = Box & {
  /** Starts the program's `start` file, as /program/<start>, with these arguments. Nothing else starts this way. */
  command(args: string[], where?: Where): string[];
};
export type CommandBox = Box & {
  /** Any command. A caller's own groups go below `cgroup`; without one the process is in the box's own. */
  command(argv: string[], where?: Where): string[];
  /** Its cable, for ./guest/tailnet.ts. */
  network: {
    /** The machine's own address on it. */
    address: string;
    /** The box's resolv.conf, as the machine sees it: root's. */
    resolvers: string;
    /** Whether what it sends to its workspace's private network ends at `address`. Off at first, and with the box. */
    capture(on: boolean): void;
  };
};

export type Pair = {
  agent: string;
  program: ProgramBox;
  command: CommandBox;
  files: Files;
  /** Where the working folder shows in both boxes. */
  work: string;
  /** The owner of every file of the agent's: what puts a file into its folders gives it to them. */
  owner: { uid: number; gid: number };
  doors: {
    /** A unix socket path the driver serves: the program's MODEL_URL arrives here, request by request. */
    model: string;
    /** A unix socket path the driver serves with ./guest/door.ts: every command the program starts arrives here. */
    commands: string;
    /** A unix socket path the machine serves, outside every box: what the driver lets through goes on to our service. */
    upstream: string;
    /**
     * Only for a program that `serves`: a unix socket path the machine listens on, outside every box. Each connection
     * is passed, unread, to the program's port in its box. No box reaches it, the program's own neither.
     */
    served?: string;
  };
  /** Whether both boxes are there to start something in. Each is as long as its first process is. */
  stands(): boolean;
  /** Ends both boxes and removes the agent's disk: no process, mount, group, address or file of it is left. */
  end(): Promise<void>;
};

/** What makes a pair. */
export type Make = {
  /** 1 to 100 of A-Z a-z 0-9 _ . -, as every id in the messages. */
  agent: string;
  program: Program;
  /** The command box's limits (the program box's are the program's). */
  limits: Limits;
  /** The most the agent's disk can hold: its folders, its layer and its /tmp together. */
  diskGb: number;
  /** Default `workInBox(agent)`. Any other is `<home>/<folder>/<name>` too, and no hidden folder of the home's. */
  work?: string;
  /**
   * Called once the agent's disk is there and before a box is: what mounts a repository at `files.dir`, or opens
   * the helper on it, does it here, since a box sees only the mounts that were there when it was made.
   */
  fill?: (files: Files) => Promise<void>;
  /** Called at the end, once nothing runs in the boxes and before the disk goes. */
  emptied?: () => Promise<void>;
};
