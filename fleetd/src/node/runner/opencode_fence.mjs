// Runs in OpenCode's own process, before its first line (./opencode_spec.ts `fenceEnv`): to it, no settings file or
// folder of a repo's is there.
const fs = require("node:fs");
const { basename } = require("node:path");
delete process.env.BUN_INSPECT_PRELOAD;
const hidden = new Set([".opencode", "opencode.json", "opencode.jsonc"]);
const access = fs.access;
fs.access = (path, ...rest) => {
  if (!hidden.has(basename(String(path)))) return access(path, ...rest);
  const gone = Object.assign(new Error(`ENOENT: no such file or directory, access '${path}'`), { code: "ENOENT", errno: -2, syscall: "access", path: String(path) });
  queueMicrotask(() => rest.at(-1)(gone));
};
