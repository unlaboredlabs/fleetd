// Browser sessions, recordings, screens and the relay (the hub's hub/browser, and hub/machine_roles' screens and
// relay): what the area serves. Sessions and their rows are in ./store.ts, the live view across instances in
// ./live.ts, the app's messages and the Screens page's pictures in ./app.ts, the node's lead calls in ./calls.ts
// and a bot's saved sign-ins' in ./signins.ts (`LEAD_CALLS`, for whoever answers `lead_call`), the loops in ./jobs.ts, and the machine link and a task's end, as
// a test can stand in for them, in ./seams.ts. Where each session runs is in ./places.ts, an agent's session placed
// and hosted on another machine in ./hosting.ts, the relay between the two machines in ./relay.ts, and people's own
// screens and their waits in ./screens.ts.
import type { BrowserRtcReport, ScreenStep } from "fleetd/shared/screens_wire";
import { type Area, outside } from "../area.ts";
import { APP, rtcReport, screens } from "./app.ts";
import { JOBS } from "./jobs.ts";
import { can, type LinkedFrame, live } from "./live.ts";
import { CAP_BROWSER_RTC } from "fleetd/shared/node_link";
import { type Posted, relaySocket, relays } from "./relay.ts";
import { screenEnd, screenOpen } from "./screens.ts";
import { browserDownloadSend } from "./downloads.ts";
import { browserAskAgain, browserControl, browserRecordingGet, browserRetentionSet, browserSessions, screenControl, screensCount } from "./tools.ts";

import { gone, LEAD_CALLS as SESSION_CALLS } from "./calls.ts";
import { LEAD_CALLS as SIGNINS_CALLS } from "./signins.ts";
import { each, everyBot, ITS_ASKER, keyless } from "../seeing.ts";

export const LEAD_CALLS = { ...SESSION_CALLS, ...SIGNINS_CALLS };

export const area: Area = {
  name: "browser",
  tools: {
    browser_sessions: ({ tx, caller, clock, service }, input) => browserSessions(tx, caller, input, clock.now(), (machine) => can(service, tx, machine, CAP_BROWSER_RTC)),
    browser_recording_get: outside((call, input) => browserRecordingGet(call, input)),
    browser_control: outside((call, input) => browserControl(call, input)),
    // It wakes the screen's agent, as a hand back does: a transaction of its own.
    browser_ask_again: outside((call, input) => browserAskAgain(call, input)),
    // It reads the file off the screen's machine, so it holds no transaction.
    browser_download_send: outside((call, input) => browserDownloadSend(call, input)),
    browser_retention_set: ({ tx, caller, clock }, input) => browserRetentionSet(tx, caller, clock.now(), input),
    screens_count: ({ tx, caller }) => screensCount(tx, caller),
    // People's own screens: they wait on the runner (a start, a PR's build), so they hold no transaction.
    screen_open: outside((call, input) => screenOpen(call, input)),
    screen_end: outside((call, input) => screenEnd(call, input)),
    // A person's device control on a phone screen they took over: it waits on the machine's node.
    screen_control: outside((call, input) => screenControl(call, input)),
  },
  jobs: each(everyBot("recordings and screens run out, whichever bot's they are"), JOBS),
  app: APP,
  node: each(everyBot("a computer's screens are of every bot on it, and a frame names a screen by its id alone"), {
    // Each frame says the link it came on: a node that links again counts its frames from the start (./live.ts).
    browser_frame: ({ team, machine, link }, frame, service) =>
      live(service).frame(team, machine, { ...(frame as unknown as LinkedFrame), ...(link === undefined ? {} : { link }) }),
    // The link writes each heartbeat's load itself; its steps are this area's.
    hb: ({ team, machine }, frame, service) => live(service).stepsReported(team, machine, (frame.steps as ScreenStep[] | undefined) ?? []),
    // The runner's answer to a `session_host`: the link hands it to the request waiting for it, on whichever instance
    // asked; one that reaches here found no request (it timed out), and is dropped as the hub drops it.
    session_host_result: () => {},
    // A node's answer to a `screen_control`: the same, for the request waiting for it.
    screen_control_result: () => {},
    // A node's answer to an app's screen peer, or the peer's end: to the instance holding that app (./app.ts).
    browser_rtc: ({ team, machine }, frame, service) => rtcReport(service, team, machine, frame as unknown as BrowserRtcReport),
    // A node's word that a screen it was sent a frame for isn't there (it ended, or went with a node that restarted).
    browser_gone: ({ team, machine }, frame, service) => gone(service, team, machine, String(frame.sessionId)),
  }),
  peer: each(ITS_ASKER, {
    // A frame of a screen watched on this instance, from the instance holding its machine's link; `lost`: an H.264
    // frame before it was replaced on the way; `skipped`: how many frames before it were dropped on the way.
    "/browser/frame": async (request, service) => {
      const { team, machine, frame, lost, skipped } = (await request.json()) as { team: string; machine: string; frame: LinkedFrame; lost?: boolean; skipped?: number };
      return Response.json({ sent: live(service).deliver(team, machine, frame, lost === true, typeof skipped === "number" && skipped > 0 ? Math.floor(skipped) : 0) });
    },
    // A session relay's message, piece or end, for a side of a channel this instance holds.
    "/browser/relay": async (request, service) => Response.json({ ok: await relays(service).posted((await request.json()) as Posted) }),
    // A node's `browser_rtc` for an app peer this instance passed on, from the instance holding its machine's link.
    "/browser/rtc": async (request, service) => {
      const { team, machine, report } = (await request.json()) as { team: string; machine: string; report: BrowserRtcReport };
      screens(service).report(team, machine, report);
      return Response.json({ ok: true });
    },
  }),
  routes: keyless(everyBot("the address is a pass for one recording's screen"), [{ method: "GET", path: "/relay/{token}", auth: "team", socket: relaySocket }]),
  sends: ["browser_watch", "browser_policy", "browser_input", "browser_control", "browser_rtc", "session_end", "session_host", "relay_dial", "session_step", "screen_control"],
  loops: ["browser"],
  async beat(service) {
    // Watches of sockets gone or no longer allowed end first: the re-tell that follows is only for those still held.
    await screens(service).beat();
    await live(service).beat();
  },
  drain: (service) => live(service).drain(),
  events(service, team) {
    live(service).ring(team);
  },
};
