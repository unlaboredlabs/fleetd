// A real iPhone's live view over its cable, for the screen of a lend (sim_screen.ts, with the phone's own tools): the
// phone's screen captured as QuickTime does (fleetd-frames `phone`, ../../screen/frames.swift), through the same frames,
// H.264 and MP4 as a simulator's. A person watches it smooth (a frame as the phone's screen changes, 60 a second at
// most), and each lend's video is recorded for replay as a simulator's is. Over Wi-Fi there is no such capture: the
// screen shows the lend's screenshots (a few a second) until the phone is on its cable again (SimScreen `liveAgain`).
//
// macOS counts the phone's screen as a camera, so the capture needs the Camera permission: macOS asks at the Mac the
// first time a capture starts, and `cameraCheck` says where it stands for the phone's setup checklist.
import { join } from "node:path";
import type { Live } from "./screen.ts";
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

/** The Camera permission as fleetd-frames has it (`ask`: macOS's prompt first, where nobody has answered), or undefined
 * where it can't be read (not a Mac, or the helper doesn't build). It never prompts unless asked. */
export async function cameraAccess(frames: string, ask = false): Promise<CameraAccess | undefined> {
  if (process.platform !== "darwin") return undefined;
  try {
    const p = Bun.spawn([await ensureHelper(frames), "camera", ...(ask ? ["ask"] : [])], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const [said] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    const access = said.trim() as CameraAccess;
    return ACCESS.includes(access) ? access : undefined;
  } catch {
    return undefined;
  }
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
