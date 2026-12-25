// The hosted sandbox template, built from scratch at boat.dev as a runner builds it the first time (the recipe of
// src/node/sandbox/remote/boxes.ts on boat's current base image), then deleted. A runner builds it only when its
// account has none, so a break from outside (a source in boat's image, an unpinned download) would otherwise show
// first when someone's new bot can't start. The Nightly workflow runs it with a boat.dev key of fleetd's own
// (BOAT_API_KEY); without one it says so and stops. The key never goes to the output: the client masks it.
// Then a box made from it starts the Android phone as an agent's does, and the phone must reach the internet and the
// box (./android_phone_check.ts, run in the box by its Bun).
import base from "../src/sandbox/image/Dockerfile" with { type: "text" };
import { boat } from "../src/sandbox/providers/boat.ts";
import { ANDROID_BOX_SIZE } from "../src/sandbox/providers/common.ts";
import { ANDROID_SNAPSHOT, hosted, templateName } from "../src/sandbox/providers/recipe.ts";
import { TESTED } from "../src/node/runner/claude.ts";

const key = process.env.BOAT_API_KEY ?? "";
if (!key) {
  console.log("::warning::hosted-template-check: no BOAT_API_KEY secret, so the hosted template isn't checked");
  process.exit(0);
}
const recipe = hosted(base, { claude: TESTED });
// Not the runners' name: a check never answers for a template a team's runner uses.
const name = `${templateName(recipe).replace(/^fleetd-/, "fleetd-check-")}-${crypto.randomUUID().slice(0, 8)}`;
const client = boat({ key });
const started = Date.now();

/** Starts the phone in a box of its own from the template, at the size an Android session's gets. */
async function phone(): Promise<void> {
  const built = await Bun.build({ entrypoints: [`${import.meta.dir}/android_phone_check.ts`], target: "bun", minify: true });
  const [script, log] = ["/tmp/fleetd-phone-check.js", "/tmp/fleetd-phone-check.log"];
  const box = await client.create({
    template: name,
    key: name.slice(-40).replace(/^-+/, ""),
    labels: {},
    lifetimeMs: 15 * 60_000,
    size: ANDROID_BOX_SIZE,
    files: [{ path: script, content: await built.outputs[0]!.text() }],
  });
  try {
    await client.start(box.id, { argv: ["sh", "-c", `{ [ -f ${ANDROID_SNAPSHOT}/snapshot.pb ] && echo "phone: saved in the image, booted" || echo "phone: not saved in the image (its bake failed or was skipped), so it boots cold"; bun ${script}; } > ${log} 2>&1; echo "exit $?" >> ${log}`], env: {} });
    const until = Date.now() + 5 * 60_000;
    let said = "";
    while (!/^exit \d+$/m.test(said) && Date.now() < until) {
      await Bun.sleep(2_000);
      said = await client.read(box.id, log, 1_000_000).then((b) => new TextDecoder().decode(b), () => said);
    }
    for (const line of said.trim().split("\n")) console.log(`hosted-template-check: ${line}`);
    if (!/^exit 0$/m.test(said)) throw new Error("the Android phone in a box from the template didn't reach what an app under test needs");
  } finally {
    await client.destroy(box.id);
  }
}

try {
  await client.build(recipe, { name, onLog: (line) => console.log(`hosted-template-check: ${line}`) });
  console.log(`hosted-template-check: built ${name} in ${Math.round((Date.now() - started) / 1000)} s`);
} catch (error) {
  console.error(`hosted-template-check: the template didn't build: ${(error as Error).message}`);
  process.exitCode = 1;
}
try {
  if (!process.exitCode) await phone();
} catch (error) {
  console.error(`hosted-template-check: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await client.forget?.(name).catch((error: Error) => console.error(`hosted-template-check: ${name} wasn't deleted: ${error.message}`));
}
