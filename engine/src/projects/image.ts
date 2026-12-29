// A bot's computer image (the hub's hub/projects/settings.ts `imageOf`, `setupChanged`, `imageChanged` and
// `project_image_rebuild`): a repo's setup commands are its image's recipe. Its checkout's node builds the image when
// they change and on a Rebuild, keeps it, and says when it changed (the machine event `image`); the settings show it.
// Nothing of it is kept here: the node answers `project_image` with the image's state each time it is asked.
//
// What differs from the hub: a bot on the team's `hosted` machine has no image of its own: its agents' computers all start from
// fleetd's, and a Rebuild says so.
import { offline } from "fleetd/hub/api/refusals";
import type { ComputerImage, ProjectImageRebuildInput, ProjectImageRebuildOutput, ProjectRef, ProjectRepo, RepoId, WorktreeSetup } from "fleetd/contracts";
import { isoMs } from "fleetd/hub/store/time";
import type { Clock } from "fleetd/shared/clock";
import { ToolError } from "fleetd/shared/errors";
import { CAP_COMPUTER_IMAGE } from "fleetd/shared/node_link";
import { RUNNER_ID } from "fleetd/shared/sandbox";
import { append, type Caller, failure, requireRole, type Tx, unknownProject } from "../area.ts";
import { serviceLabel } from "../plugs/words.ts";
import { type Ctx, detached, fromMachine, inTx, linkOf, nodeCall, READ_TIMEOUT_MS, unknownMachine } from "./discover.ts";
import { MachineError } from "./seams.ts";
import { repoNamed, setupIn } from "./settings.ts";
import { projectGet, repos } from "./store.ts";

/** What a Rebuild of a bot on fleetd's computers answers. */
export const noImageOfItsOwn = () =>
  `On ${serviceLabel()} a bot's agents start from fleetd's own computer image and run its setup commands in each new worktree: it has no image of its own to build.`;

/** Where `repo` of the project (its own directory when none) has its files, and so its computer image. */
const checkoutOf = (r: ProjectRef, repo: ProjectRepo | undefined): ProjectRef => repo?.checkout ?? r;

/**
 * The checkout's node for `repo`'s image, and the repo's base branch (the image is built from it): undefined while
 * the node is offline or too old.
 */
async function nodeFor(c: Ctx, r: ProjectRef, repo: ProjectRepo | undefined): Promise<{ checkout: ProjectRef; base?: string } | undefined> {
  const checkout = checkoutOf(r, repo);
  const link = await linkOf(c, checkout.machineId);
  if (!link.linked || !link.can(CAP_COMPUTER_IMAGE)) return undefined;
  const own = repo ?? (await inTx(c, (tx) => repos.own(tx, r)));
  return { checkout, ...(own?.base ? { base: own.base } : {}) };
}

async function ask(c: Ctx, checkout: ProjectRef, setup: WorktreeSetup, rebuild: boolean, base: string | undefined): Promise<ComputerImage> {
  const out = await nodeCall(c, checkout.machineId, rebuild ? "project" : "read", { op: "project_image", projectId: checkout.projectId, setup, ...(rebuild ? { rebuild } : {}), ...(base ? { base } : {}) }, READ_TIMEOUT_MS);
  if (out.kind !== "project_image") throw MachineError.failed(checkout.machineId, "read", "the node sent no image");
  return out.image;
}

/**
 * `repo`'s computer image from its checkout's node, given an already-read link and base branch, with no transaction held.
 */
export async function imageFrom(
  c: Ctx,
  checkout: ProjectRef,
  link: { linked: boolean; can(cap: string): boolean },
  setup: WorktreeSetup,
  base: string | undefined,
): Promise<ComputerImage | undefined> {
  if (!link.linked || !link.can(CAP_COMPUTER_IMAGE)) return undefined;
  try {
    return await ask(c, checkout, setup, false, base);
  } catch (error) {
    if (error instanceof ToolError && error.code === "failed") return { state: "failed", log: `${error.message} ${error.fix ?? ""}`.trim() };
    return undefined;
  }
}

/**
 * `repo`'s computer image from its checkout's node, for `setup`, with no transaction held; undefined while it is
 * offline, too old or silent. A build that's due starts there. One the runner can't clone is shown failed, with why.
 */
export async function imageOf(c: Ctx, r: ProjectRef, repo: ProjectRepo | undefined, setup: WorktreeSetup): Promise<ComputerImage | undefined> {
  try {
    const node = await nodeFor(c, r, repo);
    return node ? await ask(c, node.checkout, setup, false, node.base) : undefined;
  } catch (error) {
    if (error instanceof ToolError && error.code === "failed") return { state: "failed", log: `${error.message} ${error.fix ?? ""}`.trim() };
    return undefined;
  }
}

/** The setup of `repo` (or the project's own) changed: its checkout's node builds the image for the new commands. */
export function setupChanged(c: Ctx, r: ProjectRef, repoId: RepoId | undefined): void {
  const d = detached(c);
  void (async () => {
    const [repo, setup] = await inTx(d, async (tx) => [repoId === undefined ? undefined : (await repos.get(tx, repoId))?.repo, await setupIn(tx, r, repoId)] as const);
    if (setup) await imageOf(d, r, repo, setup);
  })().catch((e: unknown) => console.warn(`projects: ${r.projectId}'s computer image wasn't asked for: ${failure(e)}`));
}

/** A checkout's computer image changed on machine `m` (the executor's `image` sink): every bot holding it reads its settings again. */
export async function imageChanged(tx: Tx, clock: Clock, m: string, projectId: string): Promise<void> {
  const checkout = { machineId: m, projectId };
  const bots: { r: ProjectRef; repo?: string }[] = [];
  if (await projectGet(tx, checkout)) bots.push({ r: checkout });
  for (const h of await repos.holders(tx, checkout)) bots.push({ r: h.project, repo: h.repo.name });
  for (const b of bots) {
    await append(tx, clock, {
      at: isoMs(clock.now()),
      type: "project.settings",
      machineId: b.r.machineId,
      projectId: b.r.projectId,
      summary: "its computer image changed",
      data: { image: true, ...(b.repo ? { repo: b.repo } : {}) },
    });
  }
}

export async function rebuild(c: Ctx, caller: Caller, input: ProjectImageRebuildInput): Promise<ProjectImageRebuildOutput> {
  const m = input.machineId;
  requireRole(caller, "operate", m);
  const r = { machineId: m, projectId: input.projectId };
  const { repo, setup, known } = await inTx(c, async (tx) => {
    if (!(await projectGet(tx, r))) throw unknownProject(r);
    const repo = await repoNamed(tx, r, input.repo);
    const known = new Set((await c.seams.machines.list(tx)).map((x) => x.machineId));
    return { repo, setup: await setupIn(tx, r, repo?.repoId), known };
  });
  if (!setup) throw new ToolError("invalid", "It has no setup commands, so it has no computer image to build.", "Set its setup commands first.");
  const checkout = checkoutOf(r, repo);
  if (!known.has(checkout.machineId)) throw unknownMachine(checkout.machineId);
  const link = await linkOf(c, checkout.machineId);
  if (!link.linked) throw offline(checkout.machineId);
  if (!link.can(CAP_COMPUTER_IMAGE)) {
    // fleetd's computers all start from fleetd's own image: the bot has nothing to rebuild.
    if (checkout.machineId === RUNNER_ID) throw new ToolError("invalid", noImageOfItsOwn());
    throw new ToolError("invalid", `${checkout.machineId}'s node is too old to build computer images.`, `Update fleetd on ${checkout.machineId} and restart its node.`);
  }
  const node = (await nodeFor(c, r, repo))!;
  const image = await ask(c, node.checkout, setup, true, node.base).catch((e) => {
    throw fromMachine(e);
  });
  const next =
    image.state === "building"
      ? "It builds in the background; new agents start from it once it's ready."
      : `${checkout.machineId} builds no computer images: its agents run as plain processes there, and setup runs in each new worktree.`;
  return { image, next };
}
