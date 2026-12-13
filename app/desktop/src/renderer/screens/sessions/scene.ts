// A phone screen's device in 3D (three.js): its body made here from deviceModel's numbers (an extruded rounded slab per
// half, its glass, its display, its buttons, an iPhone's island and camera plateau), the picture as the lit display's
// texture. It draws only when something changed (a new picture, a drag, a fold or turn on
// its way, a resize): no loop runs while it stands still, so a laptop without a graphics card keeps up.
//
// A Duo is two halves turning about its hinge, each `(180 - hinge) / 2` degrees, so a half-open one stands as a book
// facing you; shut, the whole turns a quarter to show its cover (on the left half's back, square corners on the hinge's
// side). A laptop stands half open on its side, tipped back so its lower half lies flat.
import {
  Box3,
  CanvasTexture,
  Color,
  CircleGeometry,
  Group,
  LinearFilter,
  Mesh,
  MeshBasicMaterial,
  PerspectiveCamera,
  Quaternion,
  Raycaster,
  Scene,
  Shape,
  ShapeGeometry,
  SRGBColorSpace,
  Vector2,
  Vector3,
  WebGLRenderer,
  type BufferGeometry,
  type Material,
} from "three";
import { materials } from "./finishes";
import { shadow, slab, spine } from "./hardware";
import { webgl } from "./webgl";
import { FIT, magnify, pan } from "./inspection";
import { COVER_CAMERA, type Body, type DuoBody, type Panel, type PhoneBody, type Pose, uvOf } from "./deviceModel";

/** A rounded rectangle centred on the origin, each corner its own radius (upper left, upper right, lower right, lower left). */
export function rounded(width: number, height: number, radii: readonly [number, number, number, number], shape = new Shape()): Shape {
  const x = -width / 2;
  const y = -height / 2;
  const limit = Math.min(width, height) / 2;
  const [ul, ur, lr, ll] = radii.map((r) => Math.max(0.01, Math.min(r, limit))) as [number, number, number, number];
  shape.moveTo(x + ll, y);
  shape.lineTo(x + width - lr, y);
  shape.absarc(x + width - lr, y + lr, lr, -Math.PI / 2, 0, false);
  shape.lineTo(x + width, y + height - ur);
  shape.absarc(x + width - ur, y + height - ur, ur, 0, Math.PI / 2, false);
  shape.lineTo(x + ul, y + height);
  shape.absarc(x + ul, y + height - ul, ul, Math.PI / 2, Math.PI, false);
  shape.lineTo(x, y + ll);
  shape.absarc(x + ll, y + ll, ll, Math.PI, (3 * Math.PI) / 2, false);
  return shape;
}

/** Texture coordinates for a flat shape's vertices: `at` maps a vertex's (x, y) to its (u, v). */
function mapUv(geometry: BufferGeometry, at: (x: number, y: number) => [number, number]): BufferGeometry {
  const pos = geometry.getAttribute("position");
  const uv = geometry.getAttribute("uv");
  for (let i = 0; i < pos.count; i++) {
    const [u, v] = at(pos.getX(i), pos.getY(i));
    uv.setXY(i, u, v);
  }
  uv.needsUpdate = true;
  return geometry;
}

/** All four corners alike. */
const round = (r: number): Panel["radii"] => [r, r, r, r];


/** A rounded button `length` long on an edge, centred at `at` (z the middle of the body's depth), standing 0.6 mm out of it. */
function button(length: number, at: Vector3, sideways: boolean, material: Material): Mesh {
  const g = slab(2.5, length, round(1.25), 0.7, 0.23);
  const m = new Mesh(g, material);
  m.position.copy(at);
  if (sideways) m.rotation.set(-Math.PI / 2, 0, Math.PI / 2);
  else m.rotation.y = Math.sign(at.x) * Math.PI / 2;
  m.translateZ(0.6);
  return m;
}

/** A camera lens on a back at depth `z`, its centre at (`x`, `y`): a metal ring standing out, dark glass in it. */
function lens(to: Group, x: number, y: number, z: number, size: number, m: ReturnType<typeof materials>): void {
  const seat = new Mesh(slab(size + 0.6, size + 0.6, round(size / 2 + 0.3), 0.36, 0.16), m.trim);
  const ring = new Mesh(slab(size, size, round(size / 2), 1.32, 0.26), m.frame);
  const glass = new Mesh(new CircleGeometry(size * 0.445, 64), m.lens);
  seat.position.set(x, y, z);
  ring.position.set(x, y, z - 0.22);
  glass.rotation.y = Math.PI;
  glass.position.set(x, y, z - 1.56);
  to.add(seat, ring, glass);
}

function dispose(root: Group, finishes: ReturnType<typeof materials>) {
  root.traverse((object) => {
    if (object instanceof Mesh) {
      (object.geometry as BufferGeometry).dispose();
    }
  });
  for (const material of Object.values(finishes)) material.dispose();
}

/** What `build` makes: the device's root, the meshes the picture lies on, and how to stand it. */
interface Built {
  readonly root: Group;
  readonly shells: Mesh[];
  readonly screens: Mesh[];
  readonly dispose: () => void;
  /** Stands it as `pose` (its hinge, and the display the picture goes on). */
  readonly stand: (pose: Pose) => void;
}

/** An iPhone, an iPad, a plain phone or a device without numbers: one slab, its display at the front, and what its form has on it. */
function buildPhone(body: PhoneBody, screenMaterial: Material): Built {
  const m = materials(body);
  const { screen, bezel, depth } = body;
  const width = screen.width + bezel * 2;
  const height = screen.height + bezel * 2;
  const outer = screen.radii.map((r) => r + bezel) as unknown as [number, number, number, number];
  const root = new Group();
  const add = (g: BufferGeometry, mat: Material, z = 0) => {
    const mesh = new Mesh(g, mat);
    mesh.position.z = z;
    root.add(mesh);
    return mesh;
  };
  const shell = add(slab(width, height, outer, depth, Math.min(0.85, bezel / 2)), m.frame);
  root.add(new Mesh(shadow(width, height, outer, depth), m.shadow));
  add(new ShapeGeometry(rounded(width - 1.7, height - 1.7, outer.map((r) => r - 0.85) as unknown as Panel["radii"]), 24), m.glass, 0.02);
  const back = new ShapeGeometry(rounded(width - 1.7, height - 1.7, outer.map((r) => r - 0.85) as unknown as Panel["radii"]), 24);
  back.rotateY(Math.PI);
  add(back, m.back, -depth - 0.02);
  const display = add(new ShapeGeometry(rounded(screen.width, screen.height, screen.radii), 24), screenMaterial, 0.05);
  if (body.island !== undefined) {
    const { width: iw, height: ih, top } = body.island;
    const island = add(new ShapeGeometry(rounded(iw, ih, [ih / 2, ih / 2, ih / 2, ih / 2]), 16), m.island, 0.08);
    island.position.y = screen.height / 2 - top - ih / 2;
  }
  const side = depth / 2;
  if (body.form === "iphone" || body.form === "plain") {
    // The side button on the right, the action and volume buttons on the left (Apple's places, near enough).
    root.add(button(17, new Vector3(width / 2, height * 0.14, -side), false, m.frame));
    root.add(button(7, new Vector3(-width / 2, height * 0.26, -side), false, m.frame));
    root.add(button(11, new Vector3(-width / 2, height * 0.17, -side), false, m.frame));
    root.add(button(11, new Vector3(-width / 2, height * 0.08, -side), false, m.frame));
  }
  if (body.form === "iphone" && body.island !== undefined) {
    // The camera plateau across the back's top (seen from behind, the lenses at its left: the front's right), three
    // lenses on it.
    const plateau = add(slab(width - 5, 34, round(outer[0] - 2.5), 1.65, 0.8), m.back);
    plateau.position.set(0, height / 2 - 19.5, -depth);
    for (const [x, y] of [
      [width / 2 - 13, height / 2 - 12],
      [width / 2 - 13, height / 2 - 27],
      [width / 2 - 26, height / 2 - 19.5],
    ] as const) {
      lens(root, x, y, -depth - 1.65, 12.6, m);
    }
    const column = -width / 2 + 12;
    for (const [radius, inset, offset, material] of [[3, 12, 0.03, m.frame], [2.6, 12, 0.06, m.flash], [0.62, 19.5, 0.03, m.trim], [2.9, 27, 0.03, m.trim]] as const) {
      const disk = add(new CircleGeometry(radius, 36).rotateY(Math.PI), material, -depth - 1.65 - offset);
      disk.position.x = column;
      disk.position.y = height / 2 - inset;
    }
  } else if (body.form === "ipad") {
    // The top button on the top edge near its right corner, the volume buttons high on the right edge (Simulator's
    // own iPad chrome puts them there), the front camera in the right bezel's middle, and the camera bump at the
    // back's upper corner (seen from behind its left: the front's right), a wide lens and a small one in it.
    root.add(button(16, new Vector3(width / 2 - 24, height / 2, -side), true, m.frame));
    root.add(button(10, new Vector3(width / 2, height / 2 - 21, -side), false, m.frame));
    root.add(button(10, new Vector3(width / 2, height / 2 - 34, -side), false, m.frame));
    if (body.lens !== undefined) {
      const front = add(new CircleGeometry(body.lens / 2, 32), m.lens, 0.06);
      front.position.x = screen.width / 2 + bezel / 2;
    }
    const bump = add(slab(17, 27, round(6.5), 1, 0.5), m.back);
    bump.position.set(width / 2 - 13.5, height / 2 - 18.5, -depth);
    lens(root, width / 2 - 13.5, height / 2 - 12.5, -depth - 1, 10, m);
    lens(root, width / 2 - 13.5, height / 2 - 24.5, -depth - 1, 6, m);
  } else if (body.form === "plain") {
    lens(root, width / 2 - 11, height / 2 - 11, -depth, 10, m);
  }
  mapUv(display.geometry, (x, y) => uvOf(x, y, screen, 0));
  let roll: Pose["roll"] = 0;
  return {
    root,
    shells: [shell],
    screens: [display],
    stand: (pose) => {
      if (pose.roll === roll) return;
      roll = pose.roll;
      mapUv(display.geometry, (x, y) => uvOf(x, y, screen, roll));
    },
    dispose: () => dispose(root, m),
  };
}

/**
 * An iPhone Duo: each half a slab turning about the hinge (a vertical line at x = 0 on the displays' plane), the inner
 * display's halves on their fronts, the cover display on the left half's back.
 */
function buildDuo(body: DuoBody, screenMaterial: Material): Built {
  const m = materials(body);
  const { inner, cover, bezel, depth } = body;
  const half = inner.width / 2;
  const width = half + bezel;
  const height = inner.height + bezel * 2;
  const R = inner.radii[0] + bezel;
  const shells: Mesh[] = [];
  const root = new Group();
  const content = new Group();
  root.add(content);
  const joints = { left: new Group(), right: new Group() };
  const halves = { left: new Group(), right: new Group() };
  const axis = 0.05;
  content.add(joints.left, joints.right);
  const hinge = spine(height - 1.2, depth + axis);
  const barrel = new Mesh(hinge.geometry, m.hinge);
  content.add(barrel);
  const add = (to: Group, g: BufferGeometry, mat: Material, x: number, z: number) => {
    const mesh = new Mesh(g, mat);
    mesh.position.set(x, 0, z);
    to.add(mesh);
    return mesh;
  };
  const edge = 0.5;
  const screens: Mesh[] = [];
  const seamOverlap = 1e-9;
  const screenOffset = Math.fround(half / 2) - seamOverlap;
  for (const side of ["left", "right"] as const) {
    const g = halves[side];
    joints[side].add(g);
    g.position.z = -axis;
    // Rounded on the outer side, nearly square on the hinge's.
    const sign = side === "left" ? -1 : 1;
    const radii: Panel["radii"] = side === "left" ? [R, 1.2, 1.2, R] : [1.2, R, R, 1.2];
    const cx = sign * (width / 2);
    shells.push(add(g, slab(width, height, radii, depth, edge), m.frame, cx, 0));
    const shade = new Mesh(shadow(width, height, radii, depth), m.shadow);
    shade.position.x = cx;
    g.add(shade);
    // The glass runs to the hinge line itself, so no metal shows between the halves at the crease.
    const glassRadii: Panel["radii"] = side === "left" ? [R - 0.4, 0.01, 0.01, R - 0.4] : [0.01, R - 0.4, R - 0.4, 0.01];
    add(g, new ShapeGeometry(rounded(width - 0.4, height - 0.8, glassRadii), 24), m.glass, sign * ((width - 0.4) / 2), 0.02);
    const sr: Panel["radii"] = side === "left" ? [inner.radii[0], 0.01, 0.01, inner.radii[3]] : [0.01, inner.radii[1], inner.radii[2], 0.01];
    screens.push(add(g, new ShapeGeometry(rounded(half, inner.height, sr), 24), screenMaterial, sign * screenOffset, axis));
  }
  // The cover display and its glass on the left half's back, facing away; its square corners at the hinge.
  const coverGlass = new ShapeGeometry(rounded(width - 0.8, height - 0.8, [1.2, R - 0.4, R - 0.4, 1.2]), 24);
  coverGlass.rotateY(Math.PI);
  add(halves.left, coverGlass, m.glass, -width / 2, -depth - 0.02);
  const coverShape = new ShapeGeometry(rounded(cover.width, cover.height, cover.radii), 24);
  coverShape.rotateY(Math.PI);
  // Centred on the half's back, its hinge side nearest the hinge: seen shut, the hinge is on the left.
  const coverX = -(width / 2);
  const rear = new ShapeGeometry(rounded(width - 1, height - 1, [R - edge, 0.7, 0.7, R - edge]), 24);
  add(halves.right, rear.rotateY(Math.PI), m.back, width / 2, -depth - 0.02);
  const coverMesh = add(halves.left, coverShape, screenMaterial, coverX, -depth - 0.05);
  // The cover's camera, a punch hole near its upper outer corner (where its picture leaves room for it).
  const hole = new ShapeGeometry(rounded(COVER_CAMERA.size * cover.width, COVER_CAMERA.size * cover.width, round(COVER_CAMERA.size * cover.width)), 24);
  hole.rotateY(Math.PI);
  const camera = add(halves.left, hole, m.island, 0, -depth - 0.08);
  // Seen shut its picture's right is the half's outer side: local x runs the other way.
  camera.position.set(coverX - (COVER_CAMERA.x - 0.5) * cover.width, (0.5 - COVER_CAMERA.y) * cover.height, -depth - 0.08);
  // The side button on the right half's outer edge, the volume buttons on its top.
  halves.right.add(button(14, new Vector3(width, height * 0.1, -depth / 2), false, m.frame));
  const volume = button(9, new Vector3(width * 0.55, height / 2, -depth / 2), true, m.frame);
  halves.right.add(volume);
  // The cameras on the right half's back, its upper outer corner.
  lens(halves.right, width - 11, height / 2 - 11, -depth, 10, m);
  lens(halves.right, width - 11, height / 2 - 24, -depth, 10, m);

  const [leftScreen, rightScreen] = screens as [Mesh, Mesh];
  let shown: { panel: Pose["panel"]; roll: Pose["roll"] } | undefined;
  let opening: number | undefined;
  const map = (pose: Pose) => {
    if (shown?.panel === pose.panel && shown.roll === pose.roll) return;
    shown = { panel: pose.panel, roll: pose.roll };
    // The inner display's halves lie where they do open, the crease at x = 0.
    mapUv(leftScreen.geometry, (x, y) => uvOf(x + leftScreen.position.x, y, inner, pose.roll));
    mapUv(rightScreen.geometry, (x, y) => uvOf(x + rightScreen.position.x, y, inner, pose.roll));
    // The cover, seen shut from its side: its local x runs the other way (it faces back).
    mapUv(coverMesh.geometry, (x, y) => uvOf(-x, y, cover, pose.roll));
    leftScreen.visible = rightScreen.visible = pose.panel === "inner";
    coverMesh.visible = pose.panel === "cover";
    camera.visible = pose.panel === "cover";
  };
  return {
    root,
    shells,
    screens: [leftScreen, rightScreen, coverMesh],
    stand: (pose) => {
      map(pose);
      if (opening === pose.hinge) return;
      opening = pose.hinge;
      const turn = ((180 - Math.min(180, Math.max(0, pose.hinge))) * Math.PI) / 360;
      joints.left.rotation.y = turn;
      joints.right.rotation.y = -turn;
      barrel.visible = turn > 0;
      hinge.bend(turn);
      // Shutting, the whole turns to show its cover: none from half open (130°) to open, a quarter shut.
      const shut = Math.min(1, Math.max(0, (turn - (25 * Math.PI) / 180) / ((65 * Math.PI) / 180)));
      content.rotation.y = (shut * Math.PI) / 2;
      // Centred on itself, as it now stands.
      const center = (width * Math.sin(turn) - depth - axis) / 2;
      content.position.set(0, 0, -center).applyQuaternion(content.quaternion);
    },
    dispose: () => dispose(root, m),
  };
}

/** How quickly a fold, a turn or a fit settles (a critically damped spring's rate, per second). */
const SETTLE = 9;
/** How far a drag turns the device: degrees per pixel. */
const DRAG = 0.4;
/** How far it may tip forward or back. */
const PITCH_LIMIT = 80;
/** How far a laptop is tipped back: its lower half nearly flat, seen from a little above. */
const LAPTOP_TILT = 40;

/** What a stage shows and how: set by the view, read each frame. */
export interface StageInput {
  readonly body: Body;
  readonly pose: Pose;
}

export function buildDevice(body: Body, screen: Material) {
  return body.kind === "duo" ? buildDuo(body, screen) : buildPhone(body, screen);
}

export function displayHit(built: Built, ray: Raycaster) {
  const hit = ray.intersectObject(built.root).find(({ object }) => object.visible && object instanceof Mesh && !(object.material as Material).transparent);
  if (hit?.uv === undefined || !built.screens.includes(hit.object as Mesh)) return null;
  return { x: Math.min(1, Math.max(0, hit.uv.x)), y: Math.min(1, Math.max(0, 1 - hit.uv.y)) };
}

/**
 * A device stage on `canvas`: `set` gives it the body and pose, `picture` the canvas holding the newest picture (drawn
 * on `changed`), drags turn it (`turnBy`), `face` brings it back to face you. Throws where WebGL can't start.
 */
export function createStage(canvas: HTMLCanvasElement) {
  // A software renderer (no graphics card) draws at one pixel per CSS pixel, without antialiasing: it keeps up then.
  const found = webgl();
  if (found === "none") throw new Error("no WebGL");
  const software = found === "software";
  const renderer = new WebGLRenderer({ canvas, antialias: !software, alpha: true, powerPreference: "low-power" });
  const context = renderer.getContext();
  const softwareQueue = software && context instanceof WebGL2RenderingContext ? context : undefined;
  let pending: WebGLSync | null = null;
  renderer.setPixelRatio(software ? 1 : Math.min(window.devicePixelRatio || 1, 2));
  renderer.outputColorSpace = SRGBColorSpace;
  const scene = new Scene();
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let view = FIT;
  let target = FIT;
  const extent = new Vector2(1, 1);
  const camera = new PerspectiveCamera(24, 1, 10, 5000);
  const screenMaterial = new MeshBasicMaterial({ color: new Color(0x000000), toneMapped: false });
  // The picture as the display's texture: drawn into `scaled` no larger than the view draws it (a 2853 × 2007 Duo
  // picture uploaded whole each frame is what makes a renderer fall behind), so it needs no mipmaps.
  let texture: CanvasTexture | undefined;
  let source: HTMLCanvasElement | undefined;
  const scaled = document.createElement("canvas");
  const scaledContext = scaled.getContext("2d");
  let stale = false;
  const refresh = () => {
    stale = false;
    if (source === undefined || source.width === 0 || source.height === 0 || scaledContext === null) return;
    const buffer = renderer.getDrawingBufferSize(new Vector2());
    const k = Math.min(1, (Math.max(buffer.x, buffer.y) * Math.ceil(target.zoom)) / Math.max(source.width, source.height));
    const w = Math.max(1, Math.round(source.width * k));
    const h = Math.max(1, Math.round(source.height * k));
    if (scaled.width !== w || scaled.height !== h) {
      scaled.width = w;
      scaled.height = h;
      // A texture of another size is made anew.
      texture?.dispose();
      texture = undefined;
    }
    scaledContext.imageSmoothingQuality = "medium";
    scaledContext.drawImage(source, 0, 0, w, h);
    if (texture === undefined) {
      texture = new CanvasTexture(scaled);
      texture.colorSpace = SRGBColorSpace;
      texture.generateMipmaps = false;
      texture.minFilter = LinearFilter;
      screenMaterial.map = texture;
      screenMaterial.color.set(0xffffff);
      screenMaterial.needsUpdate = true;
    } else {
      texture.needsUpdate = true;
    }
  };
  let built: Built | undefined;
  let builtFor: Body | undefined;
  /** The user's turn of the device, and the turn it settles to. */
  const turn = { yaw: 0, pitch: 0 };
  const turnTo = { yaw: 0, pitch: 0 };
  /** The pose as drawn, and the pose it settles to. */
  let hinge = 180;
  let pose: Pose | undefined;
  let roll = 0;
  let rollTo = 0;
  let laptop = 0;
  let distance = 400;
  let distanceTo = 400;
  let fitted = false;
  const holder = new Group();
  const rollGroup = new Group();
  holder.add(rollGroup);
  scene.add(holder);
  let frame: number | null = null;
  let last = 0;
  let size = { width: 1, height: 1 };
  const corner = new Vector3();
  const clearance = () => {
    if (built === undefined) return 0;
    holder.updateMatrixWorld(true);
    const tangent = Math.tan((camera.fov * Math.PI) / 360);
    let minimum = 0;
    for (const shell of built.shells) {
      const bounds = shell.geometry.boundingBox;
      if (bounds === null) continue;
      for (let index = 0; index < 8; index++) {
        corner.set(index & 1 ? bounds.max.x : bounds.min.x, index & 2 ? bounds.max.y : bounds.min.y, index & 4 ? bounds.max.z : bounds.min.z);
        corner.applyMatrix4(shell.matrixWorld);
        minimum = Math.max(minimum, corner.z + (1.025 * Math.max(Math.abs(corner.x) / camera.aspect, Math.abs(corner.y))) / tangent);
      }
    }
    return minimum;
  };

  const fit = () => {
    if (built === undefined) return;
    // The device's size as it will stand facing you (a laptop tipped back as it will be): fits the view with a margin.
    const turned = holder.quaternion.clone();
    holder.quaternion.setFromAxisAngle(new Vector3(1, 0, 0), ((pose?.laptop ? -LAPTOP_TILT : 0) * Math.PI) / 180);
    holder.updateMatrixWorld(true);
    const box = new Box3();
    for (const shell of built.shells) box.expandByObject(shell);
    holder.quaternion.copy(turned);
    holder.updateMatrixWorld(true);
    const s = box.getSize(new Vector3());
    const aspect = size.width / size.height;
    const fov = (camera.fov * Math.PI) / 180;
    const fitH = s.y / 2 / Math.tan(fov / 2);
    const fitW = s.x / 2 / Math.tan(fov / 2) / aspect;
    distanceTo = Math.max(fitH, fitW) * 1.065 + s.z / 2;
    extent.set(fitW / (distanceTo - s.z / 2), fitH / (distanceTo - s.z / 2));
    target = pan(target, 0, 0, extent);
  };

  const step = (now: number) => {
    frame = null;
    if (softwareQueue !== undefined && pending !== null) {
      if (softwareQueue.clientWaitSync(pending, 0, 0) === softwareQueue.TIMEOUT_EXPIRED) {
        frame = requestAnimationFrame(step);
        return;
      }
      softwareQueue.deleteSync(pending);
      pending = null;
    }
    const dt = Math.min(0.05, last === 0 ? 1 / 60 : (now - last) / 1000);
    last = now;
    const k = reduced.matches ? 1 : 1 - Math.exp(-SETTLE * dt);
    const still = { moving: false };
    const ease = (from: number, to: number) => {
      const next = from + (to - from) * k;
      if (Math.abs(to - next) <= 0.05) return to;
      still.moving = true;
      return next;
    };
    if (pose !== undefined && built !== undefined) {
      hinge = ease(hinge, pose.hinge);
      built.stand({ ...pose, hinge });
    }
    roll = ease(roll, rollTo);
    laptop = ease(laptop * 100, (pose?.laptop ? 1 : 0) * 100) / 100;
    turn.yaw = ease(turn.yaw, turnTo.yaw);
    turn.pitch = ease(turn.pitch, turnTo.pitch);
    distance = ease(distance, distanceTo);
    if (view !== target) {
      view = {
        zoom: ease(view.zoom * 1000, target.zoom * 1000) / 1000,
        x: ease(view.x * size.width, target.x * size.width) / size.width,
        y: ease(view.y * size.height, target.y * size.height) / size.height,
      };
      if (!still.moving) view = target;
    }
    camera.setViewOffset(size.width * view.zoom, size.height * view.zoom, size.width * ((view.zoom - 1) / 2 - view.x), size.height * ((view.zoom - 1) / 2 - view.y), size.width, size.height);
    rollGroup.rotation.z = (roll * Math.PI) / 180;
    // A laptop is tipped back so its lower half lies flat (its halves at ±25° from upright).
    const q = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), (turn.yaw * Math.PI) / 180);
    q.multiply(new Quaternion().setFromAxisAngle(new Vector3(1, 0, 0), ((turn.pitch - laptop * LAPTOP_TILT) * Math.PI) / 180));
    holder.quaternion.copy(q);
    camera.position.set(0, 0, Math.max(distance, clearance()));
    camera.lookAt(0, 0, 0);
    if (stale) refresh();
    renderer.render(scene, camera);
    if (softwareQueue !== undefined) pending = softwareQueue.fenceSync(softwareQueue.SYNC_GPU_COMMANDS_COMPLETE, 0);
    if (still.moving) frame = requestAnimationFrame(step);
    else last = 0;
  };
  const draw = () => {
    frame ??= requestAnimationFrame(step);
  };

  return {
    /** The body and pose to show; a new body is built, a new pose is moved to. */
    set(input: StageInput) {
      if (input.body !== builtFor || pose?.roll !== input.pose.roll || pose.panel !== input.pose.panel || pose.hinge !== input.pose.hinge) {
        if (target.zoom !== 1) stale = true;
        target = FIT;
      }
      if (input.body !== builtFor) {
        if (built !== undefined) {
          rollGroup.remove(built.root);
          built.dispose();
        }
        built = buildDevice(input.body, screenMaterial);
        builtFor = input.body;
        rollGroup.add(built.root);
        // A new device stands as it is at once: nothing to move from.
        hinge = input.pose.hinge;
        roll = rollTo = input.pose.roll;
        laptop = input.pose.laptop ? 1 : 0;
        built.stand(input.pose);
      }
      // The short way round to the new roll.
      const d = ((((input.pose.roll - rollTo) % 360) + 540) % 360) - 180;
      rollTo += d;
      pose = input.pose;
      // Fit to the pose it is going to.
      const b = built;
      if (b === undefined) return;
      const was = rollGroup.rotation.z;
      b.stand(input.pose);
      rollGroup.rotation.z = (rollTo * Math.PI) / 180;
      fit();
      b.stand({ ...input.pose, hinge });
      rollGroup.rotation.z = was;
      if (!fitted) distance = distanceTo;
      fitted = true;
      draw();
    },
    /** The canvas the picture is drawn into: its texture follows it. */
    picture(next: HTMLCanvasElement | undefined) {
      source = next;
      if (next === undefined) {
        texture?.dispose();
        texture = undefined;
        screenMaterial.map = null;
        screenMaterial.color.set(0x000000);
        screenMaterial.needsUpdate = true;
      } else {
        refresh();
      }
      draw();
    },
    /** A new picture is in the canvas: copied once, as the next frame draws, however many came since. */
    changed() {
      stale = true;
      draw();
    },
    resize(width: number, height: number) {
      size = { width: Math.max(1, width), height: Math.max(1, height) };
      renderer.setSize(size.width, size.height, false);
      camera.aspect = size.width / size.height;
      camera.updateProjectionMatrix();
      fit();
      distance = distanceTo;
      refresh();
      draw();
    },
    /** A drag of `dx`, `dy` pixels turns it; at once, as the pointer moves. */
    turnBy(dx: number, dy: number) {
      turnTo.yaw += dx * DRAG;
      turnTo.pitch = Math.max(-PITCH_LIMIT, Math.min(PITCH_LIMIT, turnTo.pitch + dy * DRAG));
      turn.yaw = turnTo.yaw;
      turn.pitch = turnTo.pitch;
      draw();
    },
    zoomBy(factor: number, clientX: number, clientY: number) {
      const rect = canvas.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0 || !Number.isFinite(factor)) return;
      const next = magnify(view, factor, (clientX - rect.left) / rect.width - 0.5, (clientY - rect.top) / rect.height - 0.5, extent);
      if (Math.ceil(next.zoom) !== Math.ceil(target.zoom)) stale = true;
      view = target = next;
      draw();
    },
    panBy(dx: number, dy: number) {
      view = target = pan(view, dx / size.width, dy / size.height, extent);
      draw();
    },
    zoom: () => target.zoom,
    /** Back to facing you, fitted. */
    face() {
      // The short way round.
      turnTo.yaw = 0;
      turn.yaw = ((((turn.yaw % 360) + 540) % 360) - 180);
      turnTo.pitch = 0;
      if (target.zoom !== 1) stale = true;
      target = FIT;
      fit();
      draw();
    },
    /** Whether it is turned away from facing you. */
    turned: () => target.zoom !== 1 || Math.abs(turnTo.yaw % 360) > 0.5 || Math.abs(turnTo.pitch) > 0.5,
    /**
     * The picture's point under the viewport point (`x`, `y` from 0 to 1, from the top left), as fractions of the
     * picture (0 to 1 from its top left); null off the lit display.
     */
    pick(x: number, y: number): { x: number; y: number } | null {
      if (built === undefined) return null;
      const ray = new Raycaster();
      ray.setFromCamera(new Vector2(x * 2 - 1, 1 - y * 2), camera);
      return displayHit(built, ray);
    },
    /** Whether the renderer is a software one (no graphics card): the view then starts flat. */
    software: () => software,
    dispose() {
      if (frame !== null) cancelAnimationFrame(frame);
      if (pending !== null) softwareQueue?.deleteSync(pending);
      built?.dispose();
      texture?.dispose();
      screenMaterial.dispose();
      renderer.dispose();
      if (!canvas.isConnected) renderer.forceContextLoss();
    },
  };
}

export type Stage = ReturnType<typeof createStage>;
