// Where compact mode's marks stand (Swarm.tsx). The field is one lattice of big cells (UNIT px apart) across the whole
// panel, and a mark is a square of SIDE of them, so every lit cell falls on the ground's grid. The marks pack close, GAP
// cells apart, left to right and down, every line full edge to edge: one swarm, an order's agents side by side in it
// with no break between orders. One size whatever the count: a swarm is many small things, and 90 agents fit a
// window. Pure, so it is plain arithmetic.

/** A lattice cell, in px: a mark's cell and the 1 px between two. Big, so a lit cell reads as a solid block. */
export const UNIT = 7;

/** A mark's side, in cells: few, so each is big, and still enough for every state's shape and motion. */
export const SIDE = 5;

/** The cells between two marks, along a line and between two lines. */
const GAP = 1;

export interface SwarmLayout {
  /** Each mark's top-left cell, in the order of the agents. */
  readonly at: readonly { readonly x: number; readonly y: number }[];
  /** The marks' height, in cells. */
  readonly height: number;
  /** A full line's width, in cells: the field centres it, whatever the count, so a mark stays put as others come and go. */
  readonly used: number;
}

/** The field for `count` agents on a lattice `width` cells across, from its left edge. */
export const swarmLayout = (count: number, width: number): SwarmLayout => {
  if (count <= 0 || width <= 0) return { at: [], height: 0, used: 0 };
  const across = Math.max(1, Math.floor((width + GAP) / (SIDE + GAP)));
  const at = Array.from({ length: count }, (_, i) => ({ x: (i % across) * (SIDE + GAP), y: Math.floor(i / across) * (SIDE + GAP) }));
  return { at, height: Math.ceil(count / across) * (SIDE + GAP) - GAP, used: across * (SIDE + GAP) - GAP };
};
