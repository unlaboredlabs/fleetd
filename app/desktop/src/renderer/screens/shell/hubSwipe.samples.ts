/** CGScrollPhase: the fingers. */
export const FINGERS = { none: 0, began: 1, changed: 2, ended: 4, cancelled: 8, mayBegin: 128 } as const;
/** CGMomentumScrollPhase: the glide after they lift. */
export const MOMENTUM = { none: 0, begin: 1, continue: 2, end: 3 } as const;

export interface Scroll {
  readonly dx: number;
  readonly dy: number;
  readonly phase: number;
  readonly momentum: number;
  readonly wait: number;
}
