// Before each DOM test file (vitest.config.ts): the parts the app loads on use, or once the chat has shown (a dialog, a
// right-click menu, the toasts: ui/lib/idle.ts), loaded, as the app has them by the time anyone opens one. A test that
// opens one at once then finds it drawn, however slow the machine loads a chunk. Imported in the hook, after the test
// file's own imports and mocks.
import { beforeAll } from "vitest";

if (typeof document !== "undefined") {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
}

beforeAll(async () => {
  if (typeof document === "undefined") return;
  const [dialog, toast, menu] = await Promise.all([import("./primitives/Dialog"), import("./primitives/Toast"), import("./primitives/ContextMenu")]);
  await Promise.all([dialog.preloadDialog(), toast.preloadToasts(), menu.preloadContextMenu()]);
});
