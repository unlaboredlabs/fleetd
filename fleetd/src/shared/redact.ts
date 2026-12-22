// Secrets out of text the app shows from places the hub doesn't control: an agent's transcript, a PR's description,
// reviews and diff. This catches credentials by their shape, so a token an agent
// printed or a diff added is never shown.

export const SECRET = "[secret]";

/** Credentials recognised by their prefix or shape, replaced whole, each with the kind `keyLike` names it by. */
const SHAPES: [kind: string, pattern: string][] = [
  ["private_key", String.raw`-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$(?![\s\S]))`],
  ["fleetd_token", String.raw`\bfld_[a-z2-7]{16,}`],
  ["github_token", String.raw`\bgh[pousr]_[A-Za-z0-9]{20,}`],
  ["github_pat", String.raw`\bgithub_pat_[A-Za-z0-9_]{20,}`],
  ["anthropic_key", String.raw`\bsk-ant-[A-Za-z0-9_-]{16,}`],
  ["xai_key", String.raw`\bxai-[A-Za-z0-9_-]{20,}`],
  ["openai_key", String.raw`\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}`],
  ["slack_token", String.raw`\bxox[abposr]-[A-Za-z0-9-]{10,}`],
  ["aws_key", String.raw`\b(?:AKIA|ASIA)[0-9A-Z]{16}\b`],
  ["google_key", String.raw`\bAIza[0-9A-Za-z_-]{35}`],
  ["npm_token", String.raw`\bnpm_[A-Za-z0-9]{36}`],
  ["jwt", String.raw`\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}`],
];
const TOKENS = new RegExp(SHAPES.map(([, p]) => p).join("|"), "g");
/** The same shapes, one capture group each, so a match says which it was. */
const NAMED = new RegExp(SHAPES.map(([, p]) => `(${p})`).join("|"), "g");

/**
 * `Bearer <token>`, `https://user:pass@host` and `SOME_TOKEN=value`: the name stays, the value goes. A vault call's
 * `sealed` box and a `passphrase` count too (W549).
 */
const ASSIGNED = new RegExp(
  [
    String.raw`(?<pre>\bbearer\s+)(?<bearer>[A-Za-z0-9._~+/=-]{16,})`,
    String.raw`(?<scheme>\b[a-z][a-z0-9+.-]*://)(?<userinfo>[^\s/@:]+:[^\s/@]+)@`,
    String.raw`(?<name>\b[A-Za-z0-9_.-]*(?:secret|token|passw(?:or)?d|passphrase|sealed|api[_-]?key|access[_-]?key|private[_-]?key|credential)[A-Za-z0-9_]*["']?\s*[:=]\s*["']?)(?<value>[^\s"'\x60,;)}\]]{8,})`,
  ].join("|"),
  "gi",
);

/**
 * Whether `text` holds a credential in one of SHAPES' formats: a literal value, whatever stands beside it. The named
 * values `redact` also hides (`Bearer …`, `user:pass@`, `SOME_TOKEN=value`) go by the words around them, and aren't
 * counted here: `export API_KEY=$(cat key.txt)` holds none.
 */
export const holdsToken = (text: string): boolean => new RegExp(TOKENS.source).test(text);

/** `text` with every credential it recognises replaced by `[secret]`. */
export function redact(text: string): string {
  const tokens = text.replace(TOKENS, SECRET);
  return tokens.replace(ASSIGNED, (whole, ...args) => {
    const g = args.at(-1) as Record<string, string | undefined>;
    if (g.pre !== undefined) return `${g.pre}${SECRET}`;
    if (g.scheme !== undefined) return `${g.scheme}${SECRET}@`;
    const value = g.value ?? "";
    return /[0-9]/.test(value) && value !== SECRET ? `${g.name ?? ""}${SECRET}` : whole;
  });
}

/** A credential-shaped match in a text: its kind and where it starts (UTF-16 units), never its value. */
export type KeyLike = { kind: string; at: number };

/**
 * Where `text` holds something shaped like a credential, by kind and position only, at most `max`: for diagnostics
 * that must say a secret was there without keeping it. `bearer`, `url_credentials` and `assigned` are the named
 * values `redact` hides.
 */
export function keyLike(text: string, max = 10): KeyLike[] {
  const found: KeyLike[] = [];
  for (const m of text.matchAll(NAMED)) {
    const i = m.slice(1).findIndex((g) => g !== undefined);
    found.push({ kind: SHAPES[i]?.[0] ?? "token", at: m.index });
  }
  for (const m of text.matchAll(ASSIGNED)) {
    const g = m.groups ?? {};
    if (g.pre !== undefined) found.push({ kind: "bearer", at: m.index + g.pre.length });
    else if (g.scheme !== undefined) found.push({ kind: "url_credentials", at: m.index + g.scheme.length });
    else if (/[0-9]/.test(g.value ?? "") && !found.some((f) => f.at >= m.index && f.at < m.index + m[0].length)) {
      found.push({ kind: "assigned", at: m.index + (g.name?.length ?? 0) });
    }
  }
  return found.sort((a, b) => a.at - b.at).slice(0, max);
}
