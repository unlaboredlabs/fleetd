// The sidebar's order (W530): your pinned chats on top, in your order, then every other chat by its newest line
// (latest.ts), newest first, as Messages and the phone order theirs. The pins are the hub's (chat_pins_get / _set,
// W232): the same as on your phone and each of your desktops, at most CHAT_PINS_MAX. You pin or unpin from a row's
// menu, and drag a pinned row (or move it with ⌥↑ / ⌥↓) among the pinned ones. Another device's change (chat.pins,
// which only your devices see) moves them live. The last pins read are kept on this computer too, only so a launch
// shows them before the hub answers: a change is never made to those, but to the hub's own list, read first
// (changePins), since the list sent replaces the hub's.
import { useEffect, useMemo, useState } from "react";
import type { ProjectRef } from "../../../shared/contracts";
import type { DataLayer } from "../../src/data/queries";
import { useDataLayer, useReadOf, useToolQuery } from "../../src/data/react";
import { ahead, keptPerHub } from "./ahead";
import { projectId } from "./model";

const NONE = {} as const;
const KEPT = "fleetd.sidebarPins";
/** The most chats pinned, as the hub and the phone allow (CHAT_PINS_MAX). */
export const PINS_MAX = 9;

/** A row as the sidebar holds it while the pointer is over the list (sidebarState.ts holdRows): its key, and the
 * section it was in then (undefined: none). */
export interface HeldRow {
  readonly key: string;
  readonly section: string | undefined;
}

/**
 * `rows` as the sidebar shows them: the ones `pins` names first, as it names them, then the rest by `at` (an ISO time),
 * newest first, then by title: the ones in none of your sections, then each of `sections` (their ids, in your order;
 * sections.ts) with its own. `held`, while the pointer is over the list, keeps the unpinned rows where they were (by
 * key) among their own, so none moves under it; a row it doesn't know goes after them. A row held in another section
 * than it is in now was moved there by the person (Unhide, Move to section, a drag) and takes its own place among them
 * at once, as it will once the pointer leaves: before the first one held there that comes after it in the list's
 * order (the ones that want you first, then newest first).
 */
export const arranged = <R extends { readonly key: string; readonly at: string; readonly project: { readonly title: string }; readonly section?: string | undefined; readonly want?: unknown }>(
  rows: ReadonlyArray<R>,
  pins: readonly string[] | undefined,
  held?: readonly HeldRow[],
  sections?: readonly string[],
): R[] => {
  const pinAt = new Map((pins ?? []).map((k, i) => [k, i]));
  const pinned = rows.filter((r) => pinAt.has(r.key)).sort((a, b) => (pinAt.get(a.key) ?? 0) - (pinAt.get(b.key) ?? 0));
  const sectionAt = new Map((sections ?? []).map((id, i) => [id, i]));
  const group = (r: R) => (r.section === undefined ? -1 : (sectionAt.get(r.section) ?? -1));
  const byActivity = rows
    .filter((r) => !pinAt.has(r.key))
    .sort((a, b) => group(a) - group(b) || b.at.localeCompare(a.at) || a.project.title.localeCompare(b.project.title) || a.key.localeCompare(b.key));
  if (held === undefined) return [...pinned, ...byActivity];
  const heldAt = new Map(held.map((h, i) => [h.key, { at: i, section: h.section }]));
  const moved = (r: R) => {
    const was = heldAt.get(r.key);
    return was !== undefined && was.section !== r.section;
  };
  const rank = (r: R) => heldAt.get(r.key)?.at ?? held.length;
  const stay = byActivity.filter((r) => !moved(r)).sort((a, b) => group(a) - group(b) || rank(a) - rank(b));
  if (!byActivity.some(moved)) return [...pinned, ...stay];
  // The list's order once nothing holds it (sidebarLayout.ts sortRows), group by group, in each the ones that want you first.
  const natural = new Map(byActivity.toSorted((a, b) => group(a) - group(b) || Number(b.want !== undefined) - Number(a.want !== undefined)).map((r, i) => [r, i]));
  const order = (r: R) => natural.get(r) ?? 0;
  const come = byActivity.filter(moved).sort((a, b) => order(a) - order(b));
  const merged: R[] = [];
  let i = 0;
  for (const r of stay) {
    for (let c = come[i]; c !== undefined && order(c) < order(r); c = come[++i]) merged.push(c);
    merged.push(r);
  }
  return [...pinned, ...merged, ...come.slice(i)];
};

const kept = keptPerHub(KEPT, (raw): readonly string[] | undefined => (Array.isArray(raw) ? raw.filter((k): k is string => typeof k === "string") : undefined));

const saved = ahead({
  send: async (layer, pins: readonly ProjectRef[]) => {
    const out = await layer.call("chat_pins_set", { pins: [...pins] });
    return out.ok ? undefined : out.error.message;
  },
  read: "chat_pins_get",
  list: (answer): readonly ProjectRef[] => answer.pins,
  refused: "Couldn’t save your pins",
});

/** This hub's pins for you, by project key: your changes still on their way, else the hub's, else the ones kept from before. */
export const usePins = (): readonly string[] | undefined => {
  const layer = useDataLayer();
  const { hub } = layer;
  const read = useToolQuery("chat_pins_get", NONE).data?.pins;
  const want = saved.useAhead(layer, useReadOf("chat_pins_get", NONE));
  const pins = useMemo(() => read?.map(projectId), [read]);
  const mine = useMemo(() => want?.map(projectId), [want]);
  const [before] = useState(() => kept.read(hub));
  useEffect(() => {
    if (pins !== undefined) kept.keep(hub, pins);
  }, [hub, pins]);
  return mine ?? pins ?? before;
};

/**
 * Changes your pins on `layer`'s hub: `change` gets them as they are there and returns them changed (the same list for
 * no change), and the whole list is saved. The sidebar takes it at once. Changes made while one is on its way go after
 * it, only the newest of them; a refusal puts the hub's pins back and says why. A hub that hasn't answered with your
 * pins yet is asked first, so the list sent never lacks a chat pinned on another device; if it can't say, nothing is
 * sent, and the person hears why as for a refusal (ahead.ts).
 */
export const changePins = (layer: DataLayer, change: (pins: readonly ProjectRef[]) => readonly ProjectRef[]): Promise<void> => saved.change(layer, change);

/** `keys` with `key` pinned too, before `before` (last when that one isn't pinned, or none is named): the same list when it is pinned already. */
export const pinnedAt = (keys: readonly string[], key: string, before?: string): readonly string[] => {
  if (keys.includes(key)) return keys;
  const at = before === undefined ? -1 : keys.indexOf(before);
  return at === -1 ? [...keys, key] : [...keys.slice(0, at), key, ...keys.slice(at)];
};

/** `keys` without `key`: the same list when it isn't pinned. */
export const unpinned = (keys: readonly string[], key: string): readonly string[] => (keys.includes(key) ? keys.filter((k) => k !== key) : keys);

/**
 * `keys` in the order `order` names them, one it doesn't name (pinned on another device since) after those: the same
 * list when that is their order already.
 */
export const inOrder = (keys: readonly string[], order: readonly string[]): readonly string[] => {
  const at = new Map(order.map((k, i) => [k, i]));
  const next = [...keys].sort((a, b) => (at.get(a) ?? order.length) - (at.get(b) ?? order.length));
  return next.every((k, i) => k === keys[i]) ? keys : next;
};
