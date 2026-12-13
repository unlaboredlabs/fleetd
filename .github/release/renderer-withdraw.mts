// The desktop page withdrawal's list (renderer-withdraw.sh, rollout.yml's `page-withdraw`): edge's
// renderer-withdrawn.json read and checked with the update certificate, one archive added, and the result checked
// again once signed. The format, its signature and its limits are the app's (app/desktop/src/main/renderer-bundle.ts):
// nothing here reads a list another way than the app does. Node's own modules only, as the signing job installs none.
//
//   node renderer-withdraw.mts merge <held renderer-withdrawn.json or ""> <archive SHA-256> <floor> <list.json>
//       writes the held list (none: "") with the archive added and its floor raised to <floor>, unsigned, to
//       <list.json>, and prints what changed. Fails when the held list doesn't verify (dropping it would bring every
//       archive on it back), when the archive isn't a SHA-256, or when the list would pass the app's limit: the app
//       ignores a list longer than that, and every withdrawal on it with it.
//   node renderer-withdraw.mts served <renderer.json>
//       prints the archive SHA-256 and generation (0 for an unsequenced page) of the page renderer.json serves, once
//       it verifies
//   node renderer-withdraw.mts check <renderer-withdrawn.json> <list.json> [<archive SHA-256>]
//       exits 0 when the signed file verifies and holds exactly <list.json>'s list, or (with an archive) lists it
//
// Env: UPDATES_CERT_PEM, the certificate the app checks pages and withdrawals with.
import { readFileSync, writeFileSync } from "node:fs";
import { parseWithdrawn, verifyManifest, verifyWithdrawn, type Withdrawn } from "../../app/desktop/src/main/renderer-bundle.ts";

/** The most archives a list holds: the app's parseWithdrawn refuses a longer one whole. */
export const MAX_WITHDRAWN = 1024;
const SHA256 = /^[0-9a-f]{64}$/u;

const certificate = (): string => {
  const cert = process.env["UPDATES_CERT_PEM"] ?? "";
  if (cert.trim() === "") throw new Error("UPDATES_CERT_PEM isn't set");
  return cert;
};

const body = (path: string, what: string): unknown => {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${what} isn't JSON`);
  }
};

/** The held list with `archive` added and its floor at least `floor`. */
export const merged = (held: Withdrawn | null, archive: string, floor: number): Withdrawn => {
  if (!SHA256.test(archive)) throw new Error(`${archive} isn't an archive's SHA-256 (the page's payload.sha256, 64 lowercase hex)`);
  if (!Number.isSafeInteger(floor) || floor < 0) throw new Error(`${String(floor)} isn't a generation`);
  const old = held ?? { withdrawn: [], floor: 0 };
  const withdrawn = old.withdrawn.includes(archive) ? [...old.withdrawn] : [...old.withdrawn, archive];
  if (withdrawn.length > MAX_WITHDRAWN) {
    throw new Error(`the list holds ${String(old.withdrawn.length)} archives, the most an app reads: one more and apps ignore every withdrawal on it`);
  }
  const list = { withdrawn, floor: Math.max(old.floor, floor) };
  if (parseWithdrawn(JSON.stringify(list)) === null) throw new Error("the list doesn't read as the app reads it");
  return list;
};

const run = (command: string | undefined, args: Array<string>): void => {
  switch (command) {
    case "merge": {
      const [heldPath, archive, floor, out] = args;
      if (heldPath === undefined || archive === undefined || floor === undefined || out === undefined) throw new Error("usage: merge <held or \"\"> <sha256> <floor> <list.json>");
      let held: Withdrawn | null = null;
      if (heldPath !== "") {
        held = verifyWithdrawn(body(heldPath, "edge's renderer-withdrawn.json"), certificate());
        if (held === null) throw new Error("edge's renderer-withdrawn.json doesn't verify with UPDATES_CERT_PEM: not replacing it");
      }
      const list = merged(held, archive, /^\d{1,15}$/u.test(floor) ? Number(floor) : Number.NaN);
      writeFileSync(out, JSON.stringify(list));
      const added = held?.withdrawn.includes(archive) === true ? "already listed" : "added";
      console.log(`${archive.slice(0, 16)} ${added}: ${String(list.withdrawn.length)} of ${String(MAX_WITHDRAWN)} archives, floor ${String(held?.floor ?? 0)} -> ${String(list.floor)}`);
      return;
    }
    case "served": {
      const [path] = args;
      if (path === undefined) throw new Error("usage: served <renderer.json>");
      const page = verifyManifest(body(path, "edge's renderer.json"), certificate());
      if (page === null) throw new Error("edge's renderer.json doesn't verify with UPDATES_CERT_PEM");
      console.log(`${page.sha256} ${String(page.generation ?? 0)}`);
      return;
    }
    case "check": {
      const [signed, listPath, archive] = args;
      if (signed === undefined || listPath === undefined) throw new Error("usage: check <renderer-withdrawn.json> <list.json> [<sha256>]");
      const got = verifyWithdrawn(body(signed, signed), certificate());
      if (got === null) throw new Error(`${signed} doesn't verify with UPDATES_CERT_PEM`);
      if (archive !== undefined) {
        if (!got.withdrawn.includes(archive)) throw new Error(`${signed} doesn't list ${archive.slice(0, 16)}`);
        return;
      }
      const want = parseWithdrawn(readFileSync(listPath, "utf8"));
      if (JSON.stringify(got) !== JSON.stringify(want)) throw new Error(`${signed} doesn't hold the list in ${listPath}`);
      return;
    }
    default:
      throw new Error("usage: renderer-withdraw.mts merge|served|check …");
  }
};

if (import.meta.main) {
  const [command, ...args] = process.argv.slice(2);
  try {
    run(command, args);
  } catch (e) {
    console.error(`renderer-withdraw: ${e instanceof Error ? e.message : String(e)}`);
    process.exit(1);
  }
}
