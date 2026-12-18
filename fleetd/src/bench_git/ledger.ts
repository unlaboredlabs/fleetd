import { closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { canonical, check, privateHash, privatePolicy, sha256, type PrivateGitOptions, type PrivatePull,
  type PrivateRefs, type PrivateServiceEvent } from "./contract.ts";

type Intent = Extract<PrivateServiceEvent, { event: "intent" }>;
type Result = Extract<PrivateServiceEvent, { event: "result" }>;

export function syncDirectory(directory: string) {
  const fd = openSync(directory, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export class Ledger {
  private readonly path: string;
  private readonly identitySha256: string;
  private watermark = "";
  private last?: PrivateServiceEvent;
  readonly policy;

  constructor(private readonly options: Pick<PrivateGitOptions, "directory" | "identity" | "controlsSha256" | "witness">,
    private readonly cancellation: AbortSignal) {
    this.path = join(options.directory, "ledger.jsonl");
    this.identitySha256 = privateHash(options.identity);
    this.policy = privatePolicy(options.controlsSha256);
    check(privateHash(this.policy) === options.identity.policySha256);
  }

  private contents() {
    const directory = lstatSync(this.options.directory);
    check(directory.isDirectory() && (directory.mode & 0o777) === 0o700 && lstatSync(this.path).isFile());
    const bytes = readFileSync(this.path);
    check(sha256(bytes) === this.watermark);
    return bytes;
  }

  read() {
    const rows = this.contents().toString().trimEnd().split("\n").map(line => JSON.parse(line));
    const events: PrivateServiceEvent[] = rows.filter(row => row.event);
    const last = events.at(-1);
    const prepared: PrivateRefs | undefined = last?.event === "intent" ?
      rows.find(row => row.prepared && row.intentSha256 === privateHash(last))?.prepared : undefined;
    return { events, prepared, refusals: rows.filter(row => row.refusedAtMs) };
  }

  async capture(capture: (ledger: Uint8Array) => Promise<string>) {
    check(this.last?.event === "intent" && this.last.data.op === "destroy");
    const tip = this.watermark;
    check(await capture(Uint8Array.from(this.contents())) === tip && this.watermark === tip);
    this.contents();
  }

  prepare(refs: PrivateRefs) {
    check(this.last?.event === "intent");
    this.append({ intentSha256: privateHash(this.last), prepared: refs });
  }

  private append(record: unknown) {
    const prefix = this.watermark ? this.contents() : Buffer.alloc(0);
    const bytes = Buffer.from(canonical(record) + "\n");
    const flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
    const fd = openSync(this.path, this.watermark ? flags : flags | constants.O_CREAT | constants.O_EXCL, 0o600);
    try {
      writeFileSync(fd, bytes);
      fsyncSync(fd);
    } finally { closeSync(fd); }
    this.watermark = sha256(Buffer.concat([prefix, bytes]));
    this.contents();
  }

  private envelope(submission: number) {
    const atMs = Date.now();
    check(!this.last || atMs >= this.last.atMs);
    return { submission, atMs, identitySha256: this.identitySha256, policySha256: this.options.identity.policySha256,
      seq: (this.last?.seq ?? 0) + 1, previous: this.last ? privateHash(this.last) : null };
  }

  private async acknowledge(event: PrivateServiceEvent, retirement: boolean) {
    const signal = retirement ? undefined : this.cancellation;
    const timeout = retirement ? 30_000 : Math.min(30_000, this.options.identity.deadlineMs - Date.now());
    check(timeout > 0 && !signal?.aborted);
    const interrupted = Promise.withResolvers<boolean>();
    const refuse = () => interrupted.resolve(false);
    const timer = setTimeout(refuse, timeout);
    signal?.addEventListener("abort", refuse, { once: true });
    try {
      check(await Promise.race([this.options.witness(structuredClone(event)), interrupted.promise]) === true);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", refuse);
    }
  }

  async intent(submission: number, data: Intent["data"], live: () => void) {
    check(!this.last || this.last.event === "result");
    const intent: Intent = { ...this.envelope(submission), event: "intent", data };
    live();
    await this.acknowledge(intent, data.op === "destroy");
    live();
    if (data.op === "provision") {
      const { directory, identity } = this.options;
      mkdirSync(directory, { mode: 0o700 });
      this.append({ identity, policy: this.policy });
      syncDirectory(directory);
      syncDirectory(dirname(directory));
    }
    this.append(intent);
    this.last = intent;
  }

  async result(refs: PrivateRefs, pr: PrivatePull | null, casAtMs?: number) {
    const intent = this.last;
    check(intent?.event === "intent");
    const intentSha256 = privateHash(intent);
    let times = {};
    if (intent.data.op === "merge") {
      check(casAtMs && casAtMs >= intent.atMs);
      this.append({ intentSha256, casAtMs, refs, pr });
      const ledgerAtMs = Date.now();
      check(ledgerAtMs >= casAtMs);
      times = { casAtMs, ledgerAtMs };
    }
    const result: Result = { ...this.envelope(intent.submission), event: "result", data: { intentSha256, ok: true, refs, pr, ...times } };
    if (intent.data.op !== "destroy") this.append(result);
    this.last = result;
    await this.acknowledge(result, intent.data.op === "destroy");
  }

  refusal(actor: string, operation: string) {
    this.append({ refusedAtMs: Date.now(), actor, operationSha256: sha256(operation) });
  }
}
