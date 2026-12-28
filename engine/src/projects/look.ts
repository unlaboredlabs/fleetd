// A project's look (the hub's hub/projects/icon.ts and avatar.ts): its built-in icon, a glass being's face on a field
// of a color, and its picture, which its chat shows in place of the icon.
//
// The app uploads the picture as it was picked (attachment_put) and names the square to keep; it is decoded, turned
// as its EXIF says, cropped, shrunk to at most AVATAR_PX a side and kept alone as JPEG (the hub's own renderer,
// imported): none of the original's metadata is kept, and the upload is forgotten at once (the attachments area's
// `take`). The summary names it by `avatar`, its sha256's first 16 hex, so an app fetches its bytes once per picture.
//
// What differs from the hub: the hub renders on a worker thread of its own; here it renders on the instance's thread
// for the length of one picture (at most a few MB of PNG, JPEG or WebP), in the call's transaction.
import type { AvatarCrop, ProjectAvatarGetOutput, ProjectAvatarSetInput, ProjectAvatarSetOutput, ProjectIcon, ProjectIconSetInput, ProjectIconSetOutput, ProjectRef } from "fleetd/contracts";
import { render } from "fleetd/hub/projects/avatar-render";
import { ToolError } from "fleetd/shared/errors";
import { type Call, requireRole, type Tx, unknownProject } from "../area.ts";
import { take } from "../artifacts/attachments.ts";
import { announce } from "./settings.ts";
import { projectGet } from "./store.ts";

/** Keeps a rendered JPEG as the project's picture, or none; returns its id. The caller says so in an event. */
export async function keep(tx: Tx, atMs: number, r: ProjectRef, jpeg: Uint8Array | undefined): Promise<string | undefined> {
  if (jpeg === undefined) {
    await tx`delete from project_avatars where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    return undefined;
  }
  const kept = new Bun.CryptoHasher("sha256").update(jpeg).digest("hex").slice(0, 16);
  await tx`insert into project_avatars (machine_id, project_id, avatar, jpeg, set_ms) values (${r.machineId}, ${r.projectId}, ${kept}, ${jpeg}, ${atMs})
    on conflict (team_id, machine_id, project_id) do update set avatar = excluded.avatar, jpeg = excluded.jpeg, set_ms = excluded.set_ms`;
  return kept;
}

/** The kept picture's JPEG, as rendered; undefined with none. */
export async function jpegOf(tx: Tx, r: ProjectRef): Promise<Uint8Array | undefined> {
  const [row] = await tx<{ jpeg: Uint8Array }[]>`select jpeg from project_avatars where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row?.jpeg;
}

/** The icon picked for the project, undefined while it wears its derived one. */
export async function picked(tx: Tx, r: ProjectRef): Promise<ProjectIcon | undefined> {
  const [row] = await tx<{ face: string; color: string }[]>`select face, color from project_icons where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  return row ? { face: row.face, color: row.color } : undefined;
}

/** Puts a pick back as it was, or none, leaving the picture alone: a setup line's Undo. The caller says so in an event. */
export async function restoreIcon(tx: Tx, r: ProjectRef, icon: ProjectIcon | undefined, atMs: number): Promise<void> {
  if (icon === undefined) {
    await tx`delete from project_icons where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
    return;
  }
  await tx`insert into project_icons (machine_id, project_id, face, color, set_ms) values (${r.machineId}, ${r.projectId}, ${icon.face}, ${icon.color}, ${atMs})
    on conflict (team_id, machine_id, project_id) do update set face = excluded.face, color = excluded.color, set_ms = excluded.set_ms`;
}

/** `project_icon_set`: picks the project's icon, which forgets its picture. */
export async function iconSet({ tx, caller, clock }: Call, input: ProjectIconSetInput): Promise<ProjectIconSetOutput> {
  const r = { machineId: input.machineId, projectId: input.projectId };
  requireRole(caller, "operate", r.machineId);
  if (!(await projectGet(tx, r))) throw unknownProject(r);
  await restoreIcon(tx, r, input.icon, clock.now());
  await tx`delete from project_avatars where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  const project = await projectGet(tx, r);
  if (!project) throw unknownProject(r);
  await announce(tx, clock, r, `${project.title} has a new icon`, { icon: input.icon, avatar: null });
  return { project };
}

/**
 * `project_avatar_set` (the hub's avatar `set`): the uploaded picture rendered and kept, its upload forgotten at once; no
 * attachment removes the picture. Either way a `project.settings` event sends every open app back for a snapshot.
 */
export async function avatarSet({ tx, caller, clock, service, team }: Call, input: ProjectAvatarSetInput): Promise<ProjectAvatarSetOutput> {
  const r = { machineId: input.machineId, projectId: input.projectId };
  requireRole(caller, "operate", r.machineId);
  if (!(await projectGet(tx, r))) throw unknownProject(r);
  let kept: string | undefined;
  if (input.attachmentId !== undefined) {
    const { bytes } = await take(tx, service, team, caller, input.attachmentId);
    kept = await keep(tx, clock.now(), r, await render(bytes, input.crop as AvatarCrop | undefined));
  } else await keep(tx, clock.now(), r, undefined);
  const project = await projectGet(tx, r);
  if (!project) throw unknownProject(r);
  await announce(tx, clock, r, kept !== undefined ? `${project.title} has a new picture` : `${project.title}'s picture removed`, { avatar: kept ?? null });
  return { project };
}

/** `project_avatar_get`: the kept picture's JPEG. */
export async function avatarGet({ tx, caller }: Call, input: { machineId: string; projectId: string }): Promise<ProjectAvatarGetOutput> {
  requireRole(caller, "read", input.machineId);
  const r = { machineId: input.machineId, projectId: input.projectId };
  const [kept] = await tx<{ avatar: string; jpeg: Uint8Array }[]>`select avatar, jpeg from project_avatars where machine_id = ${r.machineId} and project_id = ${r.projectId}`;
  if (!kept) throw new ToolError("not_found", `${r.projectId} on ${r.machineId} has no picture.`, "Its letters show; project_avatar_set gives it one.");
  return { avatar: kept.avatar, mime: "image/jpeg", dataB64: Buffer.from(kept.jpeg).toString("base64") };
}
