// fleetd.sh/download/mac: the disk image of the Mac app the updater offers, from that build's own release, where nothing
// is ever replaced: whenever someone presses the button, the file is there and stays while it downloads. A build whose
// release has none falls back to the edge release's image, whose file changes with each build, and then to that
// release's page (the app's .zip is there), so the link never ends on a 404.
const RELEASE = "https://github.com/unlaboredlabs/fleetd/releases";
export const FEED = `${RELEASE}/download/edge/latest-mac.yml`;
export const DMG = `${RELEASE}/download/edge/fleetd-desktop-macos-universal.dmg`;
export const RELEASES = `${RELEASE}/tag/edge`;
export const buildDmg = (build) => `${RELEASE}/download/${build}/fleetd-desktop-macos-universal.dmg`;

const ask = (fetcher, url, init) => fetcher(url, { ...init, signal: AbortSignal.timeout(5_000) }).catch(() => undefined);

/** Whether the image is there: GitHub answers a release asset with a redirect to its storage, a missing one with 404. */
const there = async (fetcher, url) => {
  const r = await ask(fetcher, url, { method: "HEAD", redirect: "manual" });
  return r !== undefined && r.status >= 200 && r.status < 400;
};

/** Where the newest Mac app's disk image is, or undefined while there is none. */
export const macDmg = async (fetcher = fetch) => {
  const feed = await ask(fetcher, FEED);
  const build = feed?.ok ? (await feed.text().catch(() => "")).match(/\/releases\/download\/(build-[0-9.]+)\//u)?.[1] : undefined;
  if (build !== undefined && (await there(fetcher, buildDmg(build)))) return buildDmg(build);
  return (await there(fetcher, DMG)) ? DMG : undefined;
};
