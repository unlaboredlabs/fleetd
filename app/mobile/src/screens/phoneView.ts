import type { BrowserSession } from "../desktop";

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
