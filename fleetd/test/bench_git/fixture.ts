import { createHash, X509Certificate } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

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
