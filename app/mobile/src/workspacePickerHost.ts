// Holds the workspace picker sheet slot at the app's root (App.tsx) without importing WorkspacePicker.tsx at start.
// Cloud.tsx loads WorkspacePicker.tsx when a cloud sign-in asks to pick among multiple workspaces, and pickWorkspace
// mounts WorkspacePickerSheet here synchronously on the same frame.
import { createElement, useSyncExternalStore, type ComponentType } from "react";

let sheet: ComponentType | null = null;
const listeners = new Set<() => void>();

export const mountWorkspacePicker = (component: ComponentType): void => {
  if (sheet === component) return;
  sheet = component;
  for (const l of listeners) l();
};

const subscribe = (on: () => void) => {
  listeners.add(on);
  return () => void listeners.delete(on);
};

export function WorkspacePickerHost() {
  const Sheet = useSyncExternalStore(subscribe, () => sheet);
  return Sheet === null ? null : createElement(Sheet);
}
