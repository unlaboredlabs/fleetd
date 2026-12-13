import type { BrowserFrame, BrowserSession } from "../desktop";
import type { Size } from "../screen";

type ImageSlot = { readonly frame: BrowserFrame; readonly watch: number; readonly key: number };
export type FrameSlots = { readonly a?: ImageSlot; readonly b?: ImageSlot; readonly top: "a" | "b"; readonly loading?: boolean };

export function stageFrame(slots: FrameSlots, frame: BrowserFrame, watch: number): FrameSlots {
  const slot = slots.top === "a" ? "b" : "a";
  const previous = slots[slot];
  const reload = previous?.watch !== watch || (!slots.loading && previous.frame.jpegB64 === frame.jpegB64);
  const key = (previous?.key ?? 0) + (reload ? 1 : 0);
  return { ...slots, loading: true, [slot]: { frame, watch, key } };
}

export function showEndInMenu(own: boolean, connected: boolean, driving: boolean) {
  return own && connected && !driving;
}

export function turnTransform(flat: boolean, degrees: number, scaleX: number, scaleY: number) {
  "worklet";
  if (flat) return [];
  return [{ rotate: `${String(degrees)}deg` }, { scaleX }, { scaleY }];
}

export function turnScale(box: Size, device: Size, degrees: number, scale: number) {
  "worklet";
  if (degrees === 0) return scale;
  const radians = degrees * Math.PI / 180;
  const sine = Math.abs(Math.sin(radians));
  const cosine = Math.abs(Math.cos(radians));
  const width = device.width * cosine + device.height * sine;
  const height = device.width * sine + device.height * cosine;
  return Math.min(scale, box.width / width, box.height / height);
}

export function recordingLine(screen: Pick<BrowserSession, "state" | "files">): string {
  if (screen.state === "expired") return "Recording expired";
  if (screen.state === "lost") return "Recording unavailable";
  if (screen.state === "uploading") return "Saving recording…";
  return screen.files?.some((entry) => entry.file === "video_mp4" || entry.file === "video")
    ? "Watch on desktop or web"
    : "No video recording";
}

export function orbit(yaw: number, pitch: number, dx: number, dy: number) {
  "worklet";
  return { yaw: Math.max(-65, Math.min(65, yaw + dx * 0.45)), pitch: Math.max(-32, Math.min(32, pitch - dy * 0.32)) };
}

export function phoneMode(control: string, ready: boolean, inspecting: boolean) {
  if (!ready) return "waiting";
  if (control !== "human") return "watch";
  return inspecting ? "inspect" : "drive";
}
