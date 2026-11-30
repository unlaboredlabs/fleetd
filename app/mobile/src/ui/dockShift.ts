// How far what rides on the keyboard moves (ui/KeyboardDock.tsx): pure, so it is unit-tested.

/** How far the dock moves (negative: up) with the keyboard `height` up (negative, as the keyboard controller gives it). */
export const dockShift = (height: number, lift: number): number => {
  "worklet";
  return Math.min(height + lift, 0);
};
