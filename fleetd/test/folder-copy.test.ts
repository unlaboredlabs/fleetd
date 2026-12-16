import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { folderCopyPiece, packTar, safeArchivePath, safeSymlinkTarget, unpackTar } from "../src/shared/folder_copy.ts";
import { folderCopyOf, packFolder, restoreFolderPiece } from "../src/node/sessions/folder_copy.ts";

const dirs: string[] = [];
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "fleetd-folder-copy-"));
  dirs.push(d);
  return d;
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("folder_copy and folder_restore", () => {
  test("packs root-relative files deterministically, skips excluded paths, and skips upload when sha256 matches", async () => {
    const src = temp();
    mkdirSync(join(src, "notes"), { recursive: true });
    mkdirSync(join(src, "node_modules/pkg"), { recursive: true });
    mkdirSync(join(src, ".fleetd"), { recursive: true });
    mkdirSync(join(src, ".git"), { recursive: true });
    writeFileSync(join(src, "README.md"), "hello bot\n");
    writeFileSync(join(src, "notes/plan.txt"), "step 1\nstep 2\n");
    writeFileSync(join(src, "node_modules/pkg/index.js"), "ignored");
    writeFileSync(join(src, ".fleetd/state.json"), "ignored");
    writeFileSync(join(src, ".git/HEAD"), "ref: refs/heads/main\n");
    symlinkSync("notes/plan.txt", join(src, "current-plan.txt"));
    // Escaping symlink is dropped on pack.
    symlinkSync("/etc/passwd", join(src, "bad-link"));

    const first = await folderCopyOf("bot-1", src);
    expect(first.offset).toBe(0);
    expect(first.more).toBe(false);
    expect(first.size).toBeGreaterThan(0);

    // Same folder again with matching sha256 transfers zero bytes.
    const unchanged = await folderCopyOf("bot-1", src, { sha256: first.sha256 });
    expect(unchanged.offset).toBe(first.size);
    expect(unchanged.dataB64).toBe("");
    expect(unchanged.more).toBe(false);
    expect(unchanged.sha256).toBe(first.sha256);

    // Entries are root-relative with no top-level wrapper.
    const entries = unpackTar(new Uint8Array(Buffer.from(first.dataB64, "base64")));
    expect(entries.map((e) => e.path)).toEqual(["README.md", "current-plan.txt", "notes", "notes/plan.txt"]);

    // Chunked restore + idempotent retry into destination.
    const home = temp();
    const dest = join(temp(), "restored");
    const raw = new Uint8Array(Buffer.from(first.dataB64, "base64"));
    const half = Math.floor(raw.length / 2);
    restoreFolderPiece(home, { projectId: "bot-1", path: dest, offset: 0, sha256: first.sha256, data: raw.subarray(0, half), more: true });
    // Retry chunk 0 idempotently.
    restoreFolderPiece(home, { projectId: "bot-1", path: dest, offset: 0, sha256: first.sha256, data: raw.subarray(0, half), more: true });
    restoreFolderPiece(home, { projectId: "bot-1", path: dest, offset: half, sha256: first.sha256, data: raw.subarray(half), more: false });

    expect(readFileSync(join(dest, "README.md"), "utf8")).toBe("hello bot\n");
    expect(readFileSync(join(dest, "notes/plan.txt"), "utf8")).toBe("step 1\nstep 2\n");
    expect(readlinkSync(join(dest, "current-plan.txt"))).toBe("notes/plan.txt");
    expect(() => readFileSync(join(dest, "node_modules/pkg/index.js"))).toThrow();
    expect(() => readFileSync(join(dest, "bad-link"))).toThrow();

    // Retrying full restore into existing dest is idempotent.
    restoreFolderPiece(home, { projectId: "bot-1", path: dest, offset: 0, sha256: first.sha256, data: raw, more: false });
    expect(readFileSync(join(dest, "README.md"), "utf8")).toBe("hello bot\n");
  });

  test("handles empty folders, long UTF-8 paths (PAX), and stripPrefix for wrapped archives", async () => {
    const empty = temp();
    const emptyCopy = await folderCopyOf("empty-bot", empty);
    expect(emptyCopy.more).toBe(false);
    const home = temp();
    const dest = join(temp(), "empty-dest");
    restoreFolderPiece(home, {
      projectId: "empty-bot",
      path: dest,
      offset: 0,
      sha256: emptyCopy.sha256,
      data: new Uint8Array(Buffer.from(emptyCopy.dataB64, "base64")),
      more: false,
    });
    expect(unpackTar(await packFolder(dest))).toEqual([]);

    // 0-byte empty restore also succeeds cleanly.
    const zeroSha = new Bun.CryptoHasher("sha256").update(new Uint8Array(0)).digest("hex");
    const destZero = join(temp(), "zero-dest");
    restoreFolderPiece(home, { projectId: "zero-bot", path: destZero, offset: 0, sha256: zeroSha, data: new Uint8Array(0), more: false });

    // Wrapped archive with long UTF-8 path restored with stripPrefix.
    const deep = `wrapped/${"a".repeat(90)}/café/file.txt`;
    const wrappedTar = packTar([
      { kind: "dir", path: "wrapped" },
      { kind: "file", path: deep, data: new TextEncoder().encode("ok") },
      { kind: "file", path: "other/skip.txt", data: new TextEncoder().encode("skip") },
    ]);
    const wrappedSha = new Bun.CryptoHasher("sha256").update(wrappedTar).digest("hex");
    const destStripped = join(temp(), "stripped");
    restoreFolderPiece(home, {
      projectId: "wrapped-bot",
      path: destStripped,
      offset: 0,
      sha256: wrappedSha,
      data: wrappedTar,
      more: false,
      stripPrefix: "wrapped",
    });
    expect(readFileSync(join(destStripped, `${"a".repeat(90)}/café/file.txt`), "utf8")).toBe("ok");
    expect(() => readFileSync(join(destStripped, "other/skip.txt"))).toThrow();
  });

  test("rejects traversal paths, escaping symlinks, and bad checksums", () => {
    expect(safeArchivePath("../secret")).toBeUndefined();
    expect(safeArchivePath("/etc/passwd")).toBeUndefined();
    expect(safeArchivePath("a/../b")).toBeUndefined();
    expect(safeSymlinkTarget("a/b", "../../outside")).toBe(false);
    expect(safeSymlinkTarget("a/b", "../c")).toBe(true);

    const piece = folderCopyPiece(new Uint8Array([1, 2, 3, 4, 5]), undefined, 2);
    expect([piece.offset, piece.end, piece.more]).toEqual([0, 2, true]);
    const next = folderCopyPiece(new Uint8Array([1, 2, 3, 4, 5]), { offset: 2, sha256: piece.sha256 }, 2);
    expect([next.offset, next.end, next.more]).toEqual([2, 4, true]);

    const home = temp();
    expect(() =>
      restoreFolderPiece(home, {
        projectId: "bad-sha",
        path: join(temp(), "out"),
        offset: 0,
        sha256: "0".repeat(64),
        data: new Uint8Array([1, 2, 3]),
        more: false,
      }),
    ).toThrow(/checksum mismatch/);
  });
});
