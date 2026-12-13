import { describe, expect, it } from "vitest";
import { androidPlane, plane, projection } from "./deviceProjection";

function point(matrix: number[], left: number, top: number) {
  const axis = (index: number) => matrix[index]! * left + matrix[index + 4]! * top + matrix[index + 12]!;
  return [axis(0) / axis(3), axis(1) / axis(3)] as const;
}

describe("native device projection", () => {
  it("maps the front to exactly the original touch box, including both halves", () => {
    for (const split of [undefined, "across", "down"] as const) {
      const front = projection(337, 663, 32, split, 0, 0, 0);
      for (const first of [true, false]) {
        expect(point(plane(front, first, 0), 26.5, -127.3)).toEqual([26.5, -127.3]);
      }
    }
  });

  it("keeps both ends of a tilted hinge coincident from open through book and laptop", () => {
    for (const split of ["down", "across"] as const) {
      for (const turn of [0, 3, 10, 20, 25]) {
        const view = projection(334, 257, 12, split, 65, -32, turn);
        for (const end of [-1, 1]) {
          const at = (first: boolean) => point(plane(view, first, 0), split === "down" ? 0 : end * 167, split === "down" ? end * 128.5 : 0);
          expect(at(true)).toEqual(at(false));
        }
      }
    }
  });

  it("reproduces the common Android projection with nested 2D rotations and scales", () => {
    for (const split of ["down", "across"] as const) {
      for (const [yaw, pitch, turn] of [[45, 0, 0], [77, 0, 0], [-65, -32, 25], [65, 32, 25]] as const) {
        const view = projection(390, 278, 11, split, yaw, pitch, turn, true);
        for (const depth of [0, 11]) {
          for (const first of [true, false]) {
            const { translateX, translateY, rotate, scaleX, scaleY, innerRotate } = androidPlane(view, first, depth);
            const matrix = plane(view, first, depth);
            for (const [left, top] of [[0, 139], [195, 0], [-195, -139]] as const) {
              const horizontal = scaleX * (left * Math.cos(innerRotate) - top * Math.sin(innerRotate));
              const vertical = scaleY * (left * Math.sin(innerRotate) + top * Math.cos(innerRotate));
              const [screenX, screenY] = point(matrix, left, top);
              expect(horizontal * Math.cos(rotate) - vertical * Math.sin(rotate) + translateX).toBeCloseTo(screenX, 6);
              expect(horizontal * Math.sin(rotate) + vertical * Math.cos(rotate) + translateY).toBeCloseTo(screenY, 6);
            }
          }
        }
      }
    }
  });

  it("fits the near corners and the metal back at the extremes of the drag", () => {
    for (const [width, height] of [[315, 669], [669, 315], [394, 280]] as const) {
      for (const [yaw, pitch] of [[55, -11], [65, 32], [-65, -32], [-80, 50]] as const) {
        for (const split of [undefined, "across", "down"] as const) {
          const view = projection(width, height, 32, split, yaw, pitch, split ? 25 : 0);
          for (const first of [true, false]) {
            for (const depth of [0, 32]) {
              const matrix = plane(view, first, depth);
              const sign = first ? -1 : 1;
              for (const left of [sign * width / 2, split === "down" ? 0 : -sign * width / 2]) {
                for (const top of [sign * height / 2, split === "across" ? 0 : -sign * height / 2]) {
                  const [screenX, screenY] = point(matrix, left, top);
                  expect(Math.abs(screenX)).toBeLessThanOrEqual(width / 2 + 0.001);
                  expect(Math.abs(screenY)).toBeLessThanOrEqual(height / 2 + 0.001);
                }
              }
            }
          }
        }
      }
    }
  });
});
