// A real iPhone's live view over its cable, for the screen of a lend (sim_screen.ts, with the phone's own tools): the
// phone's screen captured as QuickTime does (fleetd-frames `phone`, ../../screen/frames.swift), through the same frames,
// H.264 and MP4 as a simulator's. A person watches it smooth (a frame as the phone's screen changes, 60 a second at
// most), and each lend's video is recorded for replay as a simulator's is. Over Wi-Fi there is no such capture: the
// screen shows the lend's screenshots (a few a second) until the phone is on its cable again (SimScreen `liveAgain`).
//
// macOS counts the phone's screen as a camera, so the capture needs the Camera permission: macOS asks at the Mac the
// first time a capture starts, and `cameraCheck` says where it stands for the phone's setup checklist.
import { join } from "node:path";
import { AGAIN_FIRST, AGAIN_MAX, type Live } from "./screen.ts";
import { ensureHelper, stream } from "../../screen/mac_frames.ts";
import { iosDir } from "./wrapper.ts";

/** Where fleetd-frames is built: the simulators' own (sim_screen.ts simctlTools), one build for both. */
export const framesDir = (home: string) => join(iosDir(home), "frames");

/** What the phone's capture is told: the phone's UDID, and its name (macOS may give its screen an id of its own). */
export type PhoneSeen = { udid: string; name?: string; usb: boolean };

/** Why a phone off its cable has no stream: its screen shows screenshots. */
export const OFF_CABLE = "the iPhone isn't on its cable: screenshots over Wi-Fi";

/**
 * The phone's screen as a stream, for SimTools `live`: fleetd-frames' capture while the phone is on its cable as last
 * seen (`seen`; undefined: not seen, tried anyway), else at once an error, which the screen answers with screenshots.
 */
export function phoneLive(frames: string, seen: (udid: string) => PhoneSeen | undefined = () => undefined): (udid: string) => Live {
  return (udid) => async (onFrame, onDisplay) => {
    const phone = seen(udid);
    if (phone && !phone.usb) throw new Error(OFF_CABLE);
    return stream(frames, ["phone", udid, ...(phone?.name ? [phone.name] : [])], onFrame, onDisplay);
  };
}

/** Whether macOS lets the phone's capture use the camera, as AVFoundation says it. */
export type CameraAccess = "authorized" | "denied" | "restricted" | "undetermined";

const ACCESS: CameraAccess[] = ["authorized", "denied", "restricted", "undetermined"];

/** The Camera permission as the built fleetd-frames has it, or undefined where it can't say. It never prompts. */
async function readAccess(helper: string): Promise<CameraAccess | undefined> {
  const p = Bun.spawn([helper, "camera"], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const [said] = await Promise.all([new Response(p.stdout).text(), p.exited]);
  const access = said.trim() as CameraAccess;
  return ACCESS.includes(access) ? access : undefined;
}

/**
 * The Camera permission read at each look at the phone (MacPhone `camera`), on a Mac: a helper that didn't build isn't
 * built again at every look, but after a wait as a failing capture's (AGAIN_FIRST, doubling to AGAIN_MAX), undefined
 * meanwhile. `build`: ensureHelper, or a stand-in.
 */
export function cameraReader(frames: string, build: (dir: string) => Promise<string> = ensureHelper, clock = () => performance.now()): () => Promise<CameraAccess | undefined> {
  let waitUntil = 0;
  let gap = 0;
  return async () => {
    if (clock() < waitUntil) return undefined;
    let helper: string;
    try {
      helper = await build(frames);
    } catch (e) {
      gap = Math.min(Math.max(gap * 2, AGAIN_FIRST), AGAIN_MAX);
      waitUntil = clock() + gap;
      console.warn(`${new Date().toISOString()} WARN the iPhone's Camera permission can't be read: ${(e as Error).message}`);
      return undefined;
    }
    gap = 0;
    return readAccess(helper).catch(() => undefined);
  };
}

/** A step of the phone's setup checklist. The camera's never holds the phone back: without it the view is screenshots. */
export type CameraCheck = { id: "camera"; ok: boolean; label: string; fix?: string };

/** The checklist's Camera step, for `access` (undefined: it can't be read here, and there is no step). */
export function cameraCheck(access: CameraAccess | undefined): CameraCheck | undefined {
  switch (access) {
    case undefined:
      return undefined;
    case "authorized":
      return { id: "camera", ok: true, label: "Smooth live video: the Mac lets fleetd capture the phone's screen" };
    case "undetermined":
      return {
        id: "camera",
        ok: false,
        label: "Smooth live video: macOS hasn't asked for the Camera permission yet (macOS counts the phone's screen as a camera)",
        fix: "With the phone on its cable, open its live view, then press Allow at the Mac when macOS asks whether fleetd-frames may use the camera. Until then the view is a few screenshots a second. macOS asks again after a fleetd update that rebuilds its capture helper.",
      };
    case "denied":
      return {
        id: "camera",
        ok: false,
        label: "Smooth live video: macOS refused the Camera permission, so the view is a few screenshots a second",
        fix: "At the Mac: System Settings › Privacy & Security › Camera, turn on fleetd-frames.",
      };
    case "restricted":
      return {
        id: "camera",
        ok: false,
        label: "Smooth live video: a profile on this Mac blocks the camera, so the view is a few screenshots a second",
        fix: "Ask whoever manages this Mac to allow the camera for fleetd-frames.",
      };
  }
}
