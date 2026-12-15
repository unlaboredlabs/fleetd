// Loads a session's saved secrets into a Masker for the session host's pre-model relays (Claude, agy, Codex).
// On hosted boxes where `project-env/*.json` and `box.key` are not mirrored, falls back to parsing `# fleetd:secret`
// exports from `CLAUDE_ENV_FILE` (`env.sh`) and any sourced order script `. '<path>'`.
import { existsSync, readFileSync, statSync } from "node:fs";
import { Masker } from "./mask.ts";
import { orderScriptPath, orderVarsForSpawn, projectEntries, sessionVarsPath } from "./secrets/env.ts";

export type RequestMasker = Masker | (() => Masker);

/** Parses `export NAME='...'` entries marked `# fleetd:secret` (or all entries in sourced order scripts) from a
 * session's `env.sh`, for hosted boxes where `project-env/*.json` and `box.key` are absent. Never masks plain project
 * variables or `HOME`/`TMPDIR`. */
export function parseEnvScriptSecrets(file: string, allSecrets = false, seen = new Set<string>()): [string, string][] {
  if (!file || seen.has(file) || !existsSync(file)) return [];
  seen.add(file);
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const out: [string, string][] = [];
  let i = 0;
  while (i < text.length) {
    const lineEnd = text.indexOf("\n", i);
    if (text.startsWith("export ", i)) {
      const eq = text.indexOf("='", i + 7);
      if (eq > i + 7 && (lineEnd < 0 || eq < lineEnd)) {
        const name = text.slice(i + 7, eq);
        let j = eq + 2;
        let val = "";
        while (j < text.length) {
          if (text.startsWith("'\\''", j)) {
            val += "'";
            j += 4;
          } else if (text[j] === "'") {
            j += 1;
            break;
          } else {
            val += text[j];
            j += 1;
          }
        }
        const nextNl = text.indexOf("\n", j);
        const trailer = (nextNl < 0 ? text.slice(j) : text.slice(j, nextNl)).trim();
        if ((allSecrets || trailer === "# fleetd:secret") && /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && val) out.push([name, val]);
        i = nextNl < 0 ? text.length : nextNl + 1;
        continue;
      }
    }
    const line = lineEnd < 0 ? text.slice(i) : text.slice(i, lineEnd);
    const sourced = /\.\s+'((?:[^']|'\\'')+)'/.exec(line);
    if (sourced) {
      const target = sourced[1]!.replaceAll("'\\''", "'");
      out.push(...parseEnvScriptSecrets(target, !target.endsWith("-vars.sh"), seen));
    }
    i = lineEnd < 0 ? text.length : lineEnd + 1;
  }
  return out;
}

/** Loads a session's saved secrets (project secrets + order vars) from disk into a Masker. On hosted boxes where
 * `project-env/*.json` and `box.key` are not mirrored, falls back to parsing `envFile` (`CLAUDE_ENV_FILE`). */
export function loadSessionMasker(nodeHome: string, projectId: string, orderId?: string, envFile = process.env.CLAUDE_ENV_FILE): Masker {
  const secrets: [string, string][] = nodeHome
    ? projectEntries(nodeHome, projectId)
        .filter((e) => e.secret)
        .map((e) => [e.name, e.value])
    : [];
  if (nodeHome && orderId) secrets.push(...orderVarsForSpawn(nodeHome, projectId, orderId).vars);
  if (secrets.length === 0 && envFile) secrets.push(...parseEnvScriptSecrets(envFile));
  return new Masker(secrets);
}

export function liveSessionMasker(nodeHome: string, projectId: string, orderId: string | undefined, envFile: string): () => Masker {
  const order = orderId && orderScriptPath(nodeHome, projectId, orderId);
  const paths = [sessionVarsPath(envFile), ...(order ? [order] : [])];
  const masker = new Masker();
  let previous: string | undefined;
  return () => {
    const revision = paths.map((path) => {
      const file = statSync(path, { throwIfNoEntry: false, bigint: true });
      return file && `${file.ino}:${file.mtimeNs}`;
    }).join("/");
    if (revision !== previous) {
      masker.and(loadSessionMasker(nodeHome, projectId, orderId, envFile));
      previous = revision;
    }
    return masker;
  };
}
