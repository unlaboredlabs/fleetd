import { MeshBasicMaterial, Raycaster, Vector3 } from "three";
import { describe, expect, it } from "vitest";
import { bodyOf, poseOf, uvOf, type DuoBody, type PhoneBody } from "./deviceModel";
import { spine } from "./hardware";
import { buildDevice, displayHit } from "./scene";

const duo = bodyOf("ios", "iPhone Duo", undefined) as DuoBody;
const phone = bodyOf("ios", "iPhone 17 Pro", undefined) as PhoneBody;
const screen = new MeshBasicMaterial();
const fromFront = (x: number, y: number) => new Raycaster(new Vector3(x, y, 400), new Vector3(0, 0, -1));

describe("3D display alignment", () => {
  it("joins the two display edges at the hinge without losing any pixels, even turned", () => {
    const built = buildDevice(duo, screen);
    const [left, right] = built.screens;
    if (!left || !right) throw new Error("missing inner display");
    for (const roll of [0, 90, 180, -90] as const) {
      for (const hinge of [180, 160, 130, 45, 0]) {
        built.stand({ hinge, roll, panel: "inner", laptop: false });
        built.root.updateMatrixWorld(true);
        const half = duo.inner.width / 4;
        expect(left.localToWorld(new Vector3(half, 0, 0)).distanceTo(right.localToWorld(new Vector3(-half, 0, 0)))).toBeLessThan(1e-6);
        if (hinge < 130) continue;
        const seam = displayHit(built, fromFront(0, 0));
        expect(seam?.x).toBeCloseTo(0.5, 6);
        expect(seam?.y).toBeCloseTo(0.5, 6);
        for (const [mesh, x] of [[left, -half], [right, half]] as const) {
          const point = mesh.localToWorld(new Vector3(0, 12, 0));
          const hit = displayHit(built, fromFront(point.x, point.y));
          const [u, v] = uvOf(x, 12, duo.inner, roll);
          expect(hit?.x).toBeCloseTo(u, 6);
          expect(hit?.y).toBeCloseTo(1 - v, 6);
        }
      }
    }
    built.dispose();
  });

  it("hits the lit cover, not the rear or the inactive inner display", () => {
    const built = buildDevice(duo, screen);
    built.stand(poseOf(duo, "closed", "portrait", undefined));
    built.root.updateMatrixWorld(true);
    const cover = built.screens.find((mesh) => mesh.visible);
    if (!cover) throw new Error("missing cover");
    const center = cover.getWorldPosition(new Vector3());
    expect(displayHit(built, fromFront(center.x + duo.cover.width / 4, center.y))?.x).toBeCloseTo(0.75);
    expect(displayHit(built, new Raycaster(new Vector3(0, 0, -400), new Vector3(0, 0, 1)))).toBeNull();
    built.dispose();
  });

  it("does not send presses through the island or rounded corners", () => {
    const built = buildDevice(phone, screen);
    built.root.updateMatrixWorld(true);
    expect(displayHit(built, fromFront(0, 0))?.x).toBeCloseTo(0.5);
    expect(displayHit(built, fromFront(0, phone.screen.height / 2 - 4))).toBeNull();
    expect(displayHit(built, fromFront(phone.screen.width / 2 - 1, phone.screen.height / 2 - 1))).toBeNull();
    built.dispose();
  });

  it("sweeps the spine between the two rear edges, never through the display", () => {
    const { geometry, bend } = spine(110, duo.depth);
    const points = geometry.getAttribute("position");
    for (const turn of [0, Math.PI / 8, Math.PI / 4, Math.PI / 2]) {
      bend(turn);
      expect(points.getX(0)).toBeCloseTo(-duo.depth * Math.sin(turn));
      expect(points.getX(points.count - 3)).toBeCloseTo(duo.depth * Math.sin(turn));
      for (let index = 0; index < points.count - 2; index++) {
        expect(points.getZ(index)).toBeLessThanOrEqual(0);
        expect(Math.hypot(points.getX(index), points.getZ(index))).toBeCloseTo(duo.depth, 6);
      }
    }
    geometry.dispose();
  });
});
