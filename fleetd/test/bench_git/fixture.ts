import { afterAll, beforeAll } from "bun:test";
import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statfsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Private Git syncs the ledger, every piece of evidence and its parent directory, and Git's own writes.
// Hundreds of flushes per trial exhaust real deadlines on a busy disk. Keep the same files and syncs on
// tmpfs for these tests only. Other suites need a large or executable temp volume.
const original = tmpdir();
let scratch: string | undefined;
beforeAll(() => {
  try {
    const { bavail, bsize } = statfsSync("/dev/shm");
    if (bavail * bsize < 32 * 1024 * 1024) return;
    scratch = mkdtempSync("/dev/shm/bench-");
  } catch {
    return; // No writable shared memory here. Keep the test runner's temporary directory.
  }
  process.env.TMPDIR = scratch;
});
afterAll(() => {
  if (!scratch) return;
  process.env.TMPDIR = original;
  rmSync(scratch, { recursive: true, force: true });
});

export function privateCertificate() {
  const cwd = mkdtempSync(join(tmpdir(), "private-cert-"));
  try {
    const result = Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-days", "1", "-subj", "/CN=devbox", "-addext", "subjectAltName=IP:127.0.0.1", "-out", "cert", "-keyout", "key"], { cwd });
    if (result.exitCode !== 0) throw new Error("Could not create fixture certificate");
    const cert = readFileSync(join(cwd, "cert"), "utf8");
    const key = readFileSync(join(cwd, "key"), "utf8");
    const spki = new X509Certificate(cert).publicKey.export({ type: "spki", format: "der" });
    return { cert, key, serviceSha256: createHash("sha256").update(spki).digest("hex") };
  } finally { rmSync(cwd, { recursive: true, force: true }); }
}
