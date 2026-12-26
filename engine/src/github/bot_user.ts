// The App's bot user (`<slug>[bot]`) as GitHub's public API shows it, for the noreply address a lead's commits carry.
// Asked with no token: the answer is the same for anyone.

/** `login`'s user id at the GitHub `api` is of (absent when it named none), and the status it answered. Throws when it didn't answer. */
export async function botUser(api: string, login: string): Promise<{ id?: number; status: number }> {
  const got = await fetch(`${api}/users/${encodeURIComponent(login)}`, { headers: { accept: "application/vnd.github+json", "user-agent": "fleetd" }, signal: AbortSignal.timeout(10_000) });
  const body = got.ok ? ((await got.json()) as { id?: unknown }) : undefined;
  const id = body?.id;
  return { ...(typeof id === "number" && Number.isSafeInteger(id) && id > 0 ? { id } : {}), status: got.status };
}
