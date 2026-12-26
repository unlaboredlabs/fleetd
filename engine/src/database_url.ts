// Database URLs as Bun's client takes them, for the service (src/config.ts) and what runs beside it alike. Nothing but
// the language's own: a backup runs with no packages installed.

type Env = Record<string, string | undefined>;

function need(env: Env, name: string): string {
  const value = env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

const LOOPBACK = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])$/;

/** Whether a URL's host is this machine: `localhost`, `127.*` or `[::1]`. */
export function onThisMachine(url: URL): boolean {
  return LOOPBACK.test(url.hostname);
}

/**
 * A database URL as Bun's client takes it. One for another host must say `sslmode=verify-full`: without it the
 * client would talk to whoever answers there, in the clear. libpq's `sslrootcert=system` is dropped: the client
 * already checks `sslmode=verify-full` against the public roots, and would hand a parameter it doesn't know to the
 * server, which refuses the connection.
 */
export function databaseUrl(env: Env, name: string): string {
  let url: URL;
  try {
    url = new URL(need(env, name));
  } catch (error) {
    throw new Error(error instanceof TypeError ? `${name} is not a URL` : (error as Error).message);
  }
  if (!onThisMachine(url) && url.searchParams.get("sslmode") !== "verify-full") throw new Error(`${name}: a database on another host needs sslmode=verify-full`);
  const roots = url.searchParams.get("sslrootcert");
  if (roots !== null && roots !== "system") throw new Error(`${name}: sslrootcert can only be \`system\``);
  url.searchParams.delete("sslrootcert");
  return url.href;
}
