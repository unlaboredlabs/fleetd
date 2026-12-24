// Bridges the first painted screen (Chats list, reopened Chat, or Welcome before pairing) to App.tsx's splash-hide hook without circular imports.
// Hiding the splash on the rAF right after the first screen lays out its rows avoids waiting an extra ~500-900 ms for
// UIKit's navigation-controller transitionEnd while guaranteeing the first frame is already drawn (never blank).
let handler: (() => void) | null = null;
let painted = false;

export const registerFirstScreen = (fn: () => void): void => {
  handler = fn;
  if (painted) {
    const run = fn;
    handler = null;
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
    else run();
  }
};

export const markFirstScreenPainted = (): void => {
  if (painted) return;
  painted = true;
  if (handler === null) return;
  const run = handler;
  handler = null;
  if (typeof requestAnimationFrame === "function") requestAnimationFrame(run);
  else run();
};
