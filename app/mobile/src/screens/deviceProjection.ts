export type Split = "down" | "across" | undefined;

function basis(yaw: number, pitch: number, turn: number) {
  "worklet";
  const radians = Math.PI / 180;
  const left = Math.sin(yaw * radians);
  const forward = Math.cos(yaw * radians);
  const up = Math.sin(pitch * radians);
  const level = Math.cos(pitch * radians);
  const fold = Math.sin(turn * radians);
  const open = Math.cos(turn * radians);
  return {
    xx: forward * open - left * level * fold, xy: up * fold, xz: -left * open - forward * level * fold,
    yx: left * up, yy: level, yz: forward * up,
    zx: forward * fold + left * level * open, zy: -up * open, zz: forward * level * open - left * fold,
  };
}

export function projection(width: number, height: number, depth: number, split: Split, yaw: number, pitch: number, turn: number, orthographic = false) {
  "worklet";
  const book = split === "down" ? turn : 0;
  const laptop = split === "across" ? turn : 0;
  const horizontal = Math.max(book - 77, Math.min(77 - book, yaw));
  const vertical = Math.max(-40, Math.min(80 - laptop, pitch + 1.6 * laptop));
  const first = basis(horizontal, vertical - laptop, book);
  const second = split ? basis(horizontal, vertical + laptop, -book) : first;
  const distance = orthographic ? Infinity : Math.max(900, 2 * width, 2 * height);
  let minX = 0;
  let maxX = 0;
  let minY = 0;
  let maxY = 0;
  for (let index = 0; index < (split ? 16 : 8); index++) {
    const side = index < 8 ? first : second;
    const right = (index & 1) !== 0;
    const bottom = (index & 2) !== 0;
    const localX = split === "down" && right === (index < 8) ? 0 : (right ? width : -width) / 2;
    const localY = split === "across" && bottom === (index < 8) ? 0 : (bottom ? height : -height) / 2;
    const localZ = index & 4 ? -depth : 0;
    const scale = 1 / (1 - (side.xz * localX + side.yz * localY + side.zz * localZ) / distance);
    const screenX = (side.xx * localX + side.yx * localY + side.zx * localZ) * scale;
    const screenY = (side.xy * localX + side.yy * localY + side.zy * localZ) * scale;
    minX = Math.min(minX, screenX);
    maxX = Math.max(maxX, screenX);
    minY = Math.min(minY, screenY);
    maxY = Math.max(maxY, screenY);
  }
  const fit = Math.min(1, width / Math.max(1, maxX - minX), height / Math.max(1, maxY - minY));
  return { first, second, split, distance, fit, centerX: (minX + maxX) / 2, centerY: (minY + maxY) / 2 };
}

export type Projection = ReturnType<typeof projection>;

export function androidPlane(view: Projection, first: boolean, depth: number) {
  "worklet";
  const { centerX, centerY, fit } = view;
  const axes = first ? view.first : view.second;
  const sum = Math.atan2(axes.xy - axes.yx, axes.xx + axes.yy);
  const difference = Math.atan2(axes.xy + axes.yx, axes.xx - axes.yy);
  return {
    translateX: -fit * (depth * axes.zx + centerX),
    translateY: -fit * (depth * axes.zy + centerY),
    rotate: (sum + difference) / 2,
    scaleX: fit,
    scaleY: fit * axes.zz,
    innerRotate: (sum - difference) / 2,
  };
}

export function plane(view: Projection, first: boolean, depth: number) {
  "worklet";
  const { distance, fit, centerX, centerY } = view;
  const axes = first ? view.first : view.second;
  const right = -axes.xz / distance;
  const down = -axes.yz / distance;
  const back = 1 + depth * axes.zz / distance;
  return [
    fit * (axes.xx - centerX * right), fit * (axes.xy - centerY * right), axes.xz, right,
    fit * (axes.yx - centerX * down), fit * (axes.yy - centerY * down), axes.yz, down,
    0, 0, 1, 0,
    fit * (-depth * axes.zx - centerX * back), fit * (-depth * axes.zy - centerY * back), -depth * axes.zz, back,
  ];
}
