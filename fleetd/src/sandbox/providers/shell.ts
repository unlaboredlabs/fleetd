// A detached command for providers whose command API takes no environment of its own (boat's): the environment goes
// into a private file in the box first, by a call that keeps it out of the command's text (a file write), and the
// command reads and removes it before it runs. The command's text, which a provider may keep in its history, holds no value.

/** `s` quoted for sh. */
export const shq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/** `text` for a log line or an error: every URL's query and fragment left out, so a signed link's signature never
 * reaches one. */
export const noQuery = (text: string) => text.replace(/(https?:\/\/[^\s?#]*)[?#]\S*/g, "$1?…");

/** Why `name` can't be an environment variable's name, or undefined. */
export const badName = (name: string) => (/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) ? undefined : `${JSON.stringify(name)} is not a variable name`);

/** `env` as a file sh sources: one `export NAME='value'` a line. */
export function envFile(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([k, v]) => {
      const bad = badName(k);
      if (bad) throw new Error(bad);
      return `export ${k}=${shq(v)}\n`;
    })
    .join("");
}

/** Where the environment file of one start goes: private to the box's user, gone once read. */
export const envPath = () => `/tmp/.fleetd-env-${crypto.randomUUID()}`;

/**
 * What every start of a box on fleetd's computers runs first, as root, never failing the start: outbound mail on port
 * 25 is refused, so a box can't be made to send spam straight to mail servers, which gets a whole computer account
 * stopped (launch sweep, computers S1). Each start sets it again, since a box that booted afresh has none; it isn't
 * added twice. Mail through a provider's submission ports (465, 587) needs that provider's login, and still works.
 */
export const NO_SMTP =
  "sudo -n sh -c 'for t in iptables ip6tables; do command -v $t >/dev/null || continue; " +
  "$t -C OUTPUT -p tcp --dport 25 -j REJECT 2>/dev/null || $t -I OUTPUT -p tcp --dport 25 -j REJECT; done' >/dev/null 2>&1 || true";

/**
 * The command a provider runs detached: it runs `first` (whose failure doesn't stop it), sources and removes the
 * environment file, moves to `cwd`, and becomes `argv`, with no stdin and its output to `log`.
 */
export function launcher(argv: string[], o: { envAt?: string; cwd?: string; log?: string; first?: string }): string {
  const steps: string[] = [];
  if (o.first) steps.push(`{ ${o.first}; }`);
  if (o.envAt) steps.push(`. ${shq(o.envAt)}`, `rm -f ${shq(o.envAt)}`);
  if (o.cwd) steps.push(`cd ${shq(o.cwd)}`);
  const log = shq(o.log ?? "/dev/null");
  steps.push(`exec ${argv.map(shq).join(" ")} </dev/null >>${log} 2>&1`);
  return `sh -c ${shq(steps.join(" && "))}`;
}
