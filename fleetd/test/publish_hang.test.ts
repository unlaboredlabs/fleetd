import { expect, test } from "bun:test";
import { setup, consistent, publish, type Published } from "./publish_hang_kit.ts";

setup();

/** What the releases hold, but for what names the moment it was written, and what was replaced (replace.sh). */
const lasting = (p: Published) =>
  Object.fromEntries(
    Object.entries(p.releases).map(([tag, files]) => [
      tag,
      Object.fromEntries(Object.entries(files).filter(([f]) => !/^(old|next)-/.test(f)).map(([f, bytes]) => [f, /^(release|rollout|changes)\.(json|signed)$|^SHA256SUMS$/.test(f) ? (JSON.stringify(bytes).length > 0 ? "listed" : "") : bytes])),
    ]),
  );

const HANGS = [
  // The build before's lists, half downloaded.
  "half 1 release download edge -p SHA256SUMS",
  // Its own release made, its answer lost: it is there, and never made twice.
  "after 1 release create build-0.9.12",
  // The signed rollout, half there.
  "half 1 release upload edge */next-*-rollout.signed ",
  // As on Dec 25: one of edge's files, half there; and one whose upload was whole.
  "half 1 release upload edge */next-*-fleetd-linux-x64 ",
  "after 1 release upload edge */next-*-fleetd-bun-linux-x64 ",
  // A file that has its new name, its answer lost: the old one, and the new one.
  "after 1 api -X PATCH */releases/edge/* -f name=old-*-SHA256SUMS ",
  "after 1 api -X PATCH */releases/edge/* -f name=fleetd-linux-x64 ",
];

test.concurrent("a call that hangs is cut off and tried again, and the releases end as without it", async () => {
  const [clean, hung] = await Promise.all([publish("clean", []), publish("hung", HANGS)]);
  expect([clean.status, consistent(clean).builds]).toEqual([0, ["0.9.12", "0.9.11"]]);
  // The Mac's disk image is under edge's name, and in its build's own release, which nothing replaces.
  for (const tag of ["edge", "build-0.9.11"]) expect(clean.releases[tag]).toHaveProperty(["fleetd-desktop-macos-universal.dmg"], "the Mac app of 0.9.11\n");
  expect(hung.log).toContain("GitHub didn't answer within 1 s");
  expect(hung.status).toBe(0);
  expect(lasting(hung)).toEqual(lasting(clean));
  // The app 0.9.12 didn't build is still 0.9.11's: what the half-downloaded lists said of it carried on.
  expect(consistent(hung)).toEqual(consistent(clean));
  expect(hung.calls.filter((c) => c.startsWith("ask release create build-0.9.12"))).toHaveLength(1);
  // Edge's lists went up only once every file they name had.
  const last = hung.calls.findLastIndex((c) => /^(ask|done) release upload edge .*-fleetd-linux-x64 /.test(c));
  const lists = hung.calls.findLastIndex((c) => /^ask release upload edge .*-release\.json /.test(c));
  expect([last > 0, last < lists]).toEqual([true, true]);
});
