import { BufferGeometry, Float32BufferAttribute } from "three";
import type { Panel } from "./deviceModel";

function outline(width: number, height: number, radii: Panel["radii"], segments: number) {
  const points = [];
  for (const [corner, radius] of [radii[1], radii[0], radii[3], radii[2]].entries()) {
    const centerX = (corner === 0 || corner === 3 ? 1 : -1) * (width / 2 - radius);
    const centerY = (corner < 2 ? 1 : -1) * (height / 2 - radius);
    for (let index = 0; index <= segments; index++) {
      const angle = ((corner + index / segments) * Math.PI) / 2;
      points.push({ centerX, centerY, radius, nx: Math.cos(angle), ny: Math.sin(angle) });
    }
  }
  return points;
}

function join(indices: number[], start: number, count: number) {
  for (let index = 0; index < count; index++) {
    const here = start + index;
    const next = start + ((index + 1) % count);
    indices.push(here, next, here + count, here + count, next, next + count);
  }
}

export function slab(width: number, height: number, radii: Panel["radii"], depth: number, edge: number) {
  const contour = outline(width, height, radii, width < 4 ? 6 : 20);
  const positions = [];
  const normals = [];
  const indices: number[] = [];
  const steps = 4;
  for (const face of [-1, 1]) {
    for (let step = 0; step <= steps; step++) {
      const angle = ((step + (face === -1 ? -steps : 0)) * Math.PI) / (steps * 2);
      const radial = Math.cos(angle);
      const axial = Math.sin(angle);
      const start = positions.length / 3;
      for (const { centerX, centerY, radius, nx, ny } of contour) {
        const distance = radius - edge * (1 - radial);
        positions.push(centerX + nx * distance, centerY + ny * distance, (face === -1 ? -depth : 0) + edge * (axial - face));
        normals.push(nx * radial, ny * radial, axial);
      }
      if (start > 0) join(indices, start - contour.length, contour.length);
    }
  }
  const front = positions.length / 3 - contour.length;
  for (let index = 1; index < contour.length - 1; index++) {
    indices.push(0, index + 1, index, front, front + index, front + index + 1);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("normal", new Float32BufferAttribute(normals, 3));
  geometry.setIndex(indices);
  return geometry;
}

export function shadow(width: number, height: number, radii: Panel["radii"], depth: number) {
  const contour = outline(width, height, radii, 16);
  const positions = [];
  const colors = [];
  const indices: number[] = [];
  for (const [spread, drop, opacity] of [[0, 0, 0.3], [1.4, 0.6, 0.14], [4, 1.5, 0.05], [9, 2.4, 0]] as const) {
    const start = positions.length / 3;
    for (const { centerX, centerY, radius, nx, ny } of contour) {
      positions.push(centerX + nx * (radius + spread), centerY + ny * (radius + spread) - drop, -depth / 2);
      colors.push(0.005, 0.008, 0.015, opacity);
    }
    if (start > 0) join(indices, start - contour.length, contour.length);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", new Float32BufferAttribute(positions, 3));
  geometry.setAttribute("color", new Float32BufferAttribute(colors, 4));
  geometry.setIndex(indices);
  return geometry;
}

export function spine(height: number, depth: number) {
  const steps = 32;
  const positions = new Float32BufferAttribute(new Float32Array((steps + 1) * 6 + 6), 3);
  const normals = new Float32BufferAttribute(new Float32Array(positions.count * 3), 3);
  const indices = [];
  const bottom = positions.count - 2;
  const top = bottom + 1;
  positions.setXYZ(bottom, 0, -height / 2, 0);
  positions.setXYZ(top, 0, height / 2, 0);
  normals.setXYZ(bottom, 0, -1, 0);
  normals.setXYZ(top, 0, 1, 0);
  for (let index = 0; index < steps * 2; index += 2) {
    indices.push(index, index + 1, index + 2, index + 2, index + 1, index + 3, bottom, index, index + 2, top, index + 3, index + 1);
  }
  const geometry = new BufferGeometry();
  geometry.setAttribute("position", positions);
  geometry.setAttribute("normal", normals);
  const uv = new Float32BufferAttribute(new Float32Array(positions.count * 2), 2);
  for (let index = 0; index < positions.count; index++) uv.setXY(index, 0, index % 2);
  geometry.setAttribute("uv", uv);
  geometry.setIndex(indices);
  const bend = (turn: number) => {
    for (let step = 0; step <= steps; step++) {
      const angle = (2 * step / steps - 1) * turn;
      const x = Math.sin(angle);
      const z = -Math.cos(angle);
      for (const end of [0, 1]) {
        positions.setXYZ(step * 2 + end, x * depth, (end - 0.5) * height, z * depth);
        normals.setXYZ(step * 2 + end, x, 0, z);
      }
    }
    positions.needsUpdate = normals.needsUpdate = true;
    geometry.computeBoundingSphere();
  };
  return { geometry, bend };
}
