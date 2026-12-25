// The phone app's source maps as PostHog takes them, so an error's place reads as a line of this repository
// (app/mobile/src/metrics.ts). Hermes gives an offset into the bundle; the map with the bundle's id turns it into one.
//
//   node mobile-maps.mjs build <ios|android> <build number> <map> <out dir>   a native build's embedded bundle
//   node mobile-maps.mjs export <dist> <out dir>                              `expo export --source-maps`'s, whose maps
//                                                                             it takes out of <dist>
//
// The id is what the app says it runs (metricsDevice.ts): "<platform>-<build number>", or an over-the-air bundle's md5,
// its key in the update's manifest (updates.ts). Each map is written without our source's text, its paths this
// repository's. Node alone, no packages; mobile-release.yml's maps job uploads them.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Metro names app/mobile's files by its own root, app/desktop's and fleetd's by theirs, or by the building machine's whole path. */
export const sourcePath = (source) => {
  const inRepo = /(?:^|\/)(app\/(?:mobile|desktop)\/.*)$/u.exec(source)?.[1];
  if (inRepo !== undefined) return inRepo;
  if (source.startsWith("/fleetd/")) return source.slice(1);
  return source.startsWith("/desktop/") ? `app${source}` : `app/mobile/${source.replace(/^(?:\.?\/)+/u, "")}`;
};

export const trimmed = (map, id) => {
  const { sourcesContent: _, debugId: __, debug_id: ___, ...rest } = map;
  return { ...rest, chunk_id: id, sources: map.sources.map(sourcePath) };
};

const write = (from, id, out) => {
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, `${id}.map`), JSON.stringify(trimmed(JSON.parse(readFileSync(from, "utf8")), id)));
  console.log(`${id}: ${from}`);
};

const [what, ...args] = process.argv[1]?.endsWith("mobile-maps.mjs") ? process.argv.slice(2) : ["none"];
if (what === "build" && args.length === 4) {
  const [platform, number, map, out] = args;
  write(map, `${platform}-${number}`, out);
} else if (what === "export" && args.length === 2) {
  const [dist, out] = args;
  for (const { bundle } of Object.values(JSON.parse(readFileSync(join(dist, "metadata.json"), "utf8")).fileMetadata)) {
    const file = join(dist, bundle);
    write(`${file}.map`, createHash("md5").update(readFileSync(file)).digest("hex"), out);
    rmSync(`${file}.map`);
  }
} else if (what !== "none") {
  console.error("usage: mobile-maps.mjs build <ios|android> <build number> <map> <out dir> | export <dist> <out dir>");
  process.exitCode = 2;
}
