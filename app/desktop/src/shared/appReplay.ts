// Sends a masked replay's events (renderer/src/replay) to PostHog, for the web shell and the desktop's main process.
// It rechecks the live connection's grant on every send, as AppMetrics does, and keeps nothing: what can't go is
// dropped. PostHog hands its recording settings only to the web app's own address, so the desktop's main process, whose
// window has no network, names that address itself: replays switched off there then stop in both.
import type { AppAnalytics } from "./contracts";
import { analyticsKey, type ReplayAction } from "./metricsGrant";

const ORIGIN = "https://app.fleetd.dev";
const WAIT_MS = 10_000;

const gzip = (text: string): Promise<ArrayBuffer> => new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();

export class AppReplay {
  readonly #grant: (hub: string) => AppAnalytics | undefined;
  readonly #desktop: boolean;
  #abort = new AbortController();
  #last: Promise<boolean> = Promise.resolve(true);
  #recorded: { token: string; answer: Promise<boolean> } | undefined;

  constructor(surface: "web" | "desktop", grant: (hub: string) => AppAnalytics | undefined) {
    this.#desktop = surface === "desktop";
    this.#grant = grant;
  }

  /** One part of a replay, or none to ask whether to record at all. False: it went nowhere, so recording should stop. */
  send(hub: string, part: NonNullable<ReplayAction>): Promise<boolean> {
    const { signal } = this.#abort;
    // One at a time: the parts of a session arrive in order.
    this.#last = this.#last.then(() => this.#send(hub, part, signal)).catch(() => false);
    return this.#last;
  }

  stop(): void {
    this.#abort.abort();
    this.#abort = new AbortController();
    this.#last = Promise.resolve(true);
  }

  async #send(hub: string, part: NonNullable<ReplayAction>, signal: AbortSignal): Promise<boolean> {
    const live = () => {
      const grant = signal.aborted ? undefined : this.#grant(hub);
      return grant !== undefined && analyticsKey(grant) === part.key ? grant : undefined;
    };
    const grant = live();
    if (grant === undefined || !(await this.#records(grant))) return false;
    if (part.events.length === 0) return live() !== undefined;
    const properties = JSON.stringify({
      token: grant.token, distinct_id: grant.distinctId, $session_id: part.session, $window_id: part.window,
      $lib: "web", $snapshot_source: "web", $snapshot_bytes: part.events.reduce((sum, event) => sum + event.length, 0),
    });
    // The events are JSON already.
    const body = await gzip(`[{"event":"$snapshot","timestamp":"${new Date().toISOString()}","properties":${properties.slice(0, -1)},"$snapshot_data":[${part.events.join(",")}]}}]`);
    if (live() === undefined) return false;
    return (await this.#fetch(`${grant.host}/s/?compression=gzip-js`, { method: "POST", body, headers: { "Content-Type": "text/plain" } }, signal)).ok;
  }

  /** Whether the project records replays now: asked once, and again after a no or a failure. */
  #records({ host, token }: AppAnalytics): Promise<boolean> {
    if (this.#recorded?.token === token) return this.#recorded.answer;
    const answer = this.#fetch(`${host}/array/${token}/config`, {})
      .then(async (response) => response.ok && Boolean(((await response.json()) as { sessionRecording?: unknown }).sessionRecording))
      .catch(() => false);
    const asked = { token, answer };
    this.#recorded = asked;
    void answer.then((yes) => {
      if (!yes && this.#recorded === asked) this.#recorded = undefined;
    });
    return answer;
  }

  async #fetch(url: string, init: { method?: string; body?: ArrayBuffer; headers?: Record<string, string> }, stopped?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const end = () => controller.abort();
    const timer = setTimeout(end, WAIT_MS);
    stopped?.addEventListener("abort", end, { once: true });
    try {
      return await fetch(url, {
        ...init, ...(this.#desktop ? { headers: { ...init.headers, Origin: ORIGIN } } : {}),
        credentials: "omit", referrerPolicy: "no-referrer", redirect: "error", signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
      stopped?.removeEventListener("abort", end);
    }
  }
}
