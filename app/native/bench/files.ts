/**
 * One throwaway workspace with made-up files for both apps: `bun bench/files.ts <folder> [picture or PDF…]` starts it,
 * writes how to reach it to `<folder>/hub.json` and gives a new pairing code to each GET. The bot Atlas holds very big
 * files, for `probe` to watch either app open and scroll them; the bot Storefront holds everyday ones, for pictures of
 * both.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";

const [folder = "", ...pictures] = process.argv.slice(2);
if (folder === "") throw new Error("files.ts <folder> [picture…]");
const root = path.resolve(folder);
const home = path.join(root, "hub");
mkdirSync(home, { recursive: true });
process.env["FLEETD_HOME"] = home;

const from = (file: string) => import(path.resolve(import.meta.dir, "../../../fleetd/src/hub", file));
const [{ build }, { start }, { serve }, { chat }, { pairCodes }, { store, claim, refs }, { publish }] = await Promise.all(
  ["serve/index.ts", "chat/loops.ts", "http/index.ts", "chat/index.ts", "pair/codes.ts", "intake/attachments.ts", "artifacts/index.ts"].map(from),
);

const { hub, tools } = build(home, { host: "127.0.0.1", port: 0 });
start(hub);
const server = serve(hub, tools, 0);

type Bot = { machineId: string; projectId: string };
const atlas: Bot = { machineId: "devbox", projectId: "atlas" };
const shop: Bot = { machineId: "devbox", projectId: "storefront" };
const put = (sql: string, ...values: unknown[]) => hub.db.conn.query(sql).run(...values);
const seen = new Date().toISOString();
put("INSERT INTO machines (machine_id, data) VALUES (?, ?)", "devbox", JSON.stringify({ machineId: "devbox", name: "devbox", nodeVersion: "1.0.0", status: "online", lastSeenAt: seen }));
for (const [bot, title] of [[shop, "Storefront"], [atlas, "Atlas"]] as const) {
  const data = { ...bot, title, workspaceRoot: root, lastActivityAt: seen, threads: { idle: 0, running: 0, waiting: 0, failed: 0 } };
  put("INSERT INTO projects (machine_id, project_id, search, last_activity_at, data) VALUES (?, ?, '', '', ?)", bot.machineId, bot.projectId, JSON.stringify(data));
}

/** Numbers that are the same on every run. */
let seed = 7;
const some = (below: number) => ((seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff) >>> 12) % below;
const pick = <T>(of: readonly T[]) => of[some(of.length)] as T;
const cities = ["Lisbon", "Osaka", "Tromsø", "Quito", "Nairobi", "Kraków", "Hobart", "Reykjavík"];
const words = "order parcel route driver depot label weight signature window return customs pallet scan delay weather".split(" ");
const line = (n: number) => Array.from({ length: n }, () => pick(words)).join(" ");
const upTo = (bytes: number, row: (i: number) => string, head = "") => {
  const rows = [head];
  for (let i = 1, size = head.length; size < bytes; i++) {
    const next = row(i);
    rows.push(next);
    size += next.length + 1;
  }
  return rows.filter((r) => r !== "").join("\n");
};
const MB = 1 << 20;

const table = upTo(20 * MB, (i) => `${i},${pick(cities)},"${line(4)}, ${pick(cities)}",${some(90_000) / 100},2026-${String(1 + some(12)).padStart(2, "0")}-${String(1 + some(28)).padStart(2, "0")},${pick(["delivered", "on its way", "returned"])}`, "order,city,note,kg,day,state");
const log = upTo(20 * MB, (i) => `2026-12-01T08:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z ${pick(["info ", "warn ", "error"])} depot-${some(40)} ${line(3 + some(14))}`);
const json = JSON.stringify(Array.from({ length: 40_000 }, (_, i) => ({ id: i + 1, city: pick(cities), kg: some(90_000) / 100, stops: [line(2), line(2)], late: some(9) === 0 })));
const code = upTo(MB, (i) => `export const route${i} = (parcel: Parcel): Route => plan(parcel, { depot: ${some(40)}, note: "${line(3)}" }); // ${line(4)}`);
const section = (i: number) =>
  `## ${i}. ${pick(cities)}\n\n${line(40)}. **${line(3)}** ${line(30)}, \`${pick(words)}\` ${line(25)}.\n\n- ${line(8)}\n- ${line(9)}\n- ${line(6)}\n\n| Depot | Parcels | Late |\n| --- | ---: | ---: |\n${Array.from({ length: 5 }, () => `| ${pick(cities)} | ${some(9000)} | ${some(90)} |`).join("\n")}\n\n\`\`\`ts\nconst late = parcels.filter((p) => p.state === "${pick(words)}");\n\`\`\`\n`;
const report = `# Every route of the year\n\n${upTo(1.8 * MB, section)}`;

type Kept = [name: string, mime: string, bytes: Uint8Array];
const text = (s: string) => new TextEncoder().encode(s);
const kinds: Record<string, string> = { ".png": "image/png", ".pdf": "application/pdf" };
const picture = (p: string): Kept => [path.basename(p), kinds[path.extname(p)] ?? "image/jpeg", readFileSync(p)];
const tell = (bot: Bot, name: string, title: string, format: string, content: string) =>
  publish(hub, { projectRef: bot, by: "Lead", agent: { kind: "lead" } }, { name, title, format, content });
/** Keeps the file as the bot's, and says its id. */
const keep = async (bot: Bot, [name, mime, bytes]: Kept): Promise<string> => {
  const { attachmentId } = await store(hub, { bytes }, name, mime, "key_made_up");
  claim(hub, [attachmentId], bot);
  return attachmentId;
};
const send = (bot: Bot, words: string, ids: string[]) => chat(hub).add(bot, { author: "human", text: words, source: `h${ids.join()}`, attachments: refs(hub, ids) });
const reply = (bot: Bot, words: string) => chat(hub).finish(chat(hub).add(bot, { author: "lead", streaming: true, source: `l${words.slice(0, 20)}` }).message, words);

const big: Kept[] = [
  ["orders.csv", "text/csv", text(table)],
  ["depots.log", "text/plain", text(log)],
  ["parcels.json", "text/plain", text(json)],
  ["routes.ts", "text/plain", text(code)],
  ...pictures.map(picture),
];
tell(atlas, "every-route", "Every route of the year", "md", report);
for (const file of big) send(atlas, `Here is ${file[0]}`, [await keep(atlas, file)]);
// Answered, or its bot goes on thinking and neither window ever stands still.
reply(atlas, "Thank you, all of them are here.");

// The everyday ones: today's app's own made-up reports, and a file of each kind.
const fixture = JSON.parse(readFileSync(path.resolve(import.meta.dir, "../../desktop/fixtures/artifacts-published.json"), "utf8")) as {
  calls: { tool: string; input: { name: string; version?: number }; outcome: { output: { artifact: { title: string; format: string }; content: string } } }[];
};
for (const call of fixture.calls.filter((c) => c.tool === "artifact_get" && c.input.version !== undefined).toSorted((a, b) => (a.input.version ?? 0) - (b.input.version ?? 0))) {
  const { artifact, content } = call.outcome.output;
  tell(shop, call.input.name, artifact.title, artifact.format, content);
}
const steps = ["install", "typecheck", "lint", "bundle", "link release", "upload"];
const runs = Array.from({ length: 480 }, (_, i) => `${4100 + Math.floor(i / 6)},${steps[i % 6]},2026-07-${String(1 + (Math.floor(i / 60) % 28)).padStart(2, "0")} 09:${String(i % 60).padStart(2, "0")},${(4 + ((i * 37) % 211) / 3).toFixed(2)},${i % 4 === 0 ? "yes" : "no"},${3 + ((i * 7) % 40)}%`);
const config = {
  name: "storefront",
  version: "4.12.0",
  private: true,
  checkout: { retries: 3, timeoutMs: 12_000, currency: "EUR", providers: ["card", "sepa"] },
  regions: [{ id: "eu-west", replicas: 3, primary: true, note: "Holds the orders; the others read from it" }, { id: "eu-north", replicas: 2, primary: false }],
  limits: { perMinute: 600, burst: 40.5, blocked: null },
  owners: [],
};
const retry = `/// Tries again with a longer wait each time, up to \`most\` tries.
export const retry = async <T>(most: number, run: () => Promise<T>): Promise<T> => {
  let wait = 250;
  for (let tries = 1; tries < most; tries++) {
    try {
      return await run();
    } catch {
      await Bun.sleep(wait);
    }
    wait = Math.min(wait * 2, 8000); // never longer than a person would wait for a page to come up again
  }
  return run();
};
`;
const deploy = Array.from({ length: 600 }, (_, i) => `09:${String(Math.floor(i / 60) % 60).padStart(2, "0")}:${String(i % 60).padStart(2, "0")} ${["pulled image storefront:4.12.0", "health check passed in 412 ms", "moved 25% of the traffic; error rate 0.02%, p95 184 ms, nothing slower than the release before it, going on", "warmed 1,204 product pages"][i % 4]}`);
const notes = "# Release notes\n\nThe **checkout** retries a declined card once, then says why.\n\n- Refunds show the day they arrive\n- `retry()` waits at most 8 seconds\n\n```ts\nconst done = await retry(3, charge);\n```\n";
const everyday: Kept[] = [
  ["build-profile.csv", "text/csv", text(`run,step,started,seconds,cached,share\n${runs.join("\n")}\n`)],
  ["config.json", "text/plain", text(JSON.stringify(config))],
  ["retry.ts", "text/plain", text(retry)],
  ["deploy.log", "text/plain", text(deploy.join("\n"))],
  ["notes.md", "text/plain", text(notes)],
  picture(path.resolve(import.meta.dir, "../crates/ui/tests/handbook.pdf")),
];
const kept: Record<string, string> = {};
for (const file of [...everyday, ...pictures.filter((p) => p.includes("page")).map(picture)]) kept[file[0]] = await keep(shop, file);
const block = (id: string | undefined, caption: string) => `\`\`\`fleetd-block\n${JSON.stringify({ v: 1, kind: "file", attachmentId: id, caption })}\n\`\`\``;
send(shop, "Here are the notes and the settings.", [kept["notes.md"], kept["config.json"], kept["retry.ts"]].map(String));
reply(shop, "The sweep is done: [Dependency sweep](artifact:dependency-sweep). The times are in artifact:build-times.");
reply(shop, `Every step of the last 80 runs, and what the last deploy said.\n\n${block(kept["build-profile.csv"], "Every step of the last 80 runs")}\n\n${block(kept["deploy.log"], "")}`);
if (kept["page.png"] !== undefined) send(shop, "This is how the page looks now", [kept["page.png"]]);

const codes = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response(pairCodes(hub).create(undefined, "admin").code) });
const at = { hub: `http://127.0.0.1:${String(server.port)}`, code: `http://127.0.0.1:${String(codes.port)}`, sizes: Object.fromEntries(big.map(([n, , b]) => [n, b.length])), report: report.length, ids: kept };
writeFileSync(path.join(root, "hub.json"), JSON.stringify(at));
console.log(JSON.stringify(at));
