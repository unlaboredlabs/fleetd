// Eased tint-fade stops and full-width backdrop bleed offsets for the chat's top islands and
// bottom composer (Chat.tsx, ui/EdgeEffect.tsx). On iOS 26+, FleetdEdgeEffect renders UIKit's
// native UIScrollEdgeEffect (.soft) progressive blur without stacking a second fade layer; the
// eased tint stops serve older iOS (< 26) and Android. Pure, so it is unit-tested.

/** Extra points the progressive blur and fade reach past the top islands into the thread. */
export const EDGE_TAIL = 20;
/** Extra points the progressive blur and fade reach above the floating bottom composer. */
export const BOTTOM_EDGE_TAIL = 16;

/** Negative horizontal insets that bleed an edge backdrop full-width across side strips / safe areas. */
export const edgeBackdropBleed = (bleedLeft: number, bleedRight: number): { readonly left: number; readonly right: number } => ({
  left: bleedLeft > 0 ? -bleedLeft : 0,
  right: bleedRight > 0 ? -bleedRight : 0,
});

export interface EdgeFade {
  readonly height: number;
  readonly colors: readonly [string, string, ...string[]];
  readonly locations: readonly [number, number, ...number[]];
  /** Alpha at each stop (0..1), kept alongside colors for testing and clarity. */
  readonly alphas: readonly number[];
}

const withOpacity = (hex: string, alpha: number): string => {
  const n = Number.parseInt(hex.slice(1), 16);
  const rounded = Math.round(alpha * 1000) / 1000;
  return `rgba(${String((n >> 16) & 255)},${String((n >> 8) & 255)},${String(n & 255)},${String(rounded)})`;
};

const clamp01 = (v: number): number => Math.max(0, Math.min(1, v));

/**
 * Top edge fade over the floating islands:
 * - When `statusInset > 0` (portrait iPhone with status bar across the top), holds a strong veil
 *   through the status bar so the clock and Wi-Fi icons never collide with dark bubbles, then eases
 *   smoothly behind the floating capsules to 0 at `barHeight + tail`.
 * - When `statusInset === 0` (iPhone Duo folded/unfolded side-strip), eases continuously from the
 *   top edge behind the floating capsules to 0 at `barHeight + tail`.
 */
export const topEdgeFade = (ground: string, barHeight: number, statusInset: number, tail = EDGE_TAIL): EdgeFade => {
  const height = Math.max(1, barHeight + tail);
  const stops: ReadonlyArray<readonly [number, number]> =
    statusInset > 0
      ? [
          [0, 0.96],
          [clamp01((statusInset * 0.85) / height), 0.86],
          [clamp01((statusInset + (barHeight - statusInset) * 0.5) / height), 0.44],
          [clamp01(barHeight / height), 0.12],
          [1, 0],
        ]
      : [
          [0, 0.9],
          [0.32, 0.58],
          [0.66, 0.2],
          [0.88, 0.04],
          [1, 0],
        ];
  return buildFade(ground, height, stops);
};

/**
 * Bottom edge fade under the floating composer: easing from 0 just above the composer to the ground's own colour
 * from its middle down, so no words of the chat show beside or below the message box.
 */
export const bottomEdgeFade = (ground: string, composerHeight: number, tail = BOTTOM_EDGE_TAIL): EdgeFade => {
  const height = Math.max(1, composerHeight + tail);
  const stops: ReadonlyArray<readonly [number, number]> = [
    [0, 0],
    [0.14, 0.08],
    [0.32, 0.5],
    [0.5, 0.94],
    [0.6, 1],
    [1, 1],
  ];
  return buildFade(ground, height, stops);
};

const buildFade = (ground: string, height: number, stops: ReadonlyArray<readonly [number, number]>): EdgeFade => {
  const locations = stops.map(([loc]) => loc) as unknown as readonly [number, number, ...number[]];
  const alphas = stops.map(([, alpha]) => alpha);
  const colors = alphas.map((alpha) => withOpacity(ground, alpha)) as unknown as readonly [string, string, ...string[]];
  return { height, colors, locations, alphas };
};
