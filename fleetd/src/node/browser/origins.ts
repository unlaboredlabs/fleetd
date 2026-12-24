// How a saved site's localStorage goes back into a session's browser (./signins.ts): through a tab of the broker's own
// whose every request is answered here, so no site is asked for anything.
//
// A site's goes in as the site is first opened (`FirstVisits`). Opening every saved site before the agent has its
// browser took a renderer for each, seconds of the start, for sites most sessions never open. A session of the
// broker's own pauses each document request to a site still waiting; its storage goes in through the tab, then the
// request goes on, so the site's first script finds it. A browser without tabs that stay out of its list of pages
// (`hidden`: Playwright's headless shell) takes every site's at the start (`setOrigins`). Nothing here is logged.
import { type SavedOrigin, webOrigin } from "../../shared/signins.ts";
import { by, type Cdp, closePage, NoAnswer } from "./cdp.ts";

/** How long the restore may take before the agent gets its browser anyway, with what went in by then; and how long
 * one command of it may wait for its answer: the first the browser doesn't answer ends the restore there, since the
 * ones after it would wait in vain too (a test's own). */
export const restoreTiming = { ms: 15_000, callMs: 5_000 };

/** One command of the restore's, answered by `until` and within its own wait, or a `NoAnswer`. */
export const restoreCall = (cdp: Cdp, until: number, session: string | undefined, method: string, params: Record<string, unknown> = {}) =>
  by(cdp.call(session, method, params), Math.min(until, Date.now() + restoreTiming.callMs), method);
const call = restoreCall;

/** `v` as a script's literal inside a page: nothing in it ends the script element or the line. */
const scriptLiteral = (v: unknown) => JSON.stringify(v).replace(/</g, "\\u003c");

/** A line that puts `items` into its page's site's localStorage, unless it holds something already. */
const storageLine = (items: [string, string][]) => `try{if(!localStorage.length)for(const [k,v] of ${scriptLiteral(items)})localStorage.setItem(k,v)}catch{}`;

/** The page the tab gets for a site: it puts `items` into the site's localStorage and then asks for `done`, which
 * says here that it ran. */
const storagePage = (items: [string, string][], done: string) =>
  `<!doctype html><script>${storageLine(items)}fetch(${scriptLiteral(done)}).catch(()=>{})</script>`;

const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/** The sites with storage to put back. */
const toPut = (origins: SavedOrigin[]) => origins.filter((o) => o.items.length > 0 && webOrigin(o.origin));

/** The broker's session `page` on a tab of its own: a site's own address gets a page that puts its storage in and then
 * asks for one more address, answered here too, that says it did. */
class StorageTab {
  /** What it waits on: the page it gives its site, and the address that says the page ran. */
  private hop: { doc: string; done: string; page: string; ran: () => void } | undefined;
  readonly off: () => void;

  private constructor(
    private readonly cdp: Cdp,
    private readonly page: string,
  ) {
    this.off = cdp.events((e) => {
      if (e.sessionId !== page || e.method !== "Fetch.requestPaused") return;
      const url = (e.params.request as { url?: unknown } | undefined)?.url;
      const hop = this.hop;
      const answer = hop && url === hop.doc ? hop.page : "";
      cdp.post(page, "Fetch.fulfillRequest", {
        requestId: e.params.requestId,
        responseCode: 200,
        // UTF-8 said, or a value's every character past ASCII goes in as Latin-1's.
        responseHeaders: [{ name: "Content-Type", value: "text/html; charset=utf-8" }],
        body: base64(answer),
      });
      if (hop && url === hop.done) hop.ran();
    });
  }

  static async on(cdp: Cdp, targetId: string, until: number): Promise<StorageTab> {
    const page = await by(cdp.attach(targetId), Math.min(until, Date.now() + restoreTiming.callMs), "Target.attachToTarget");
    // Every later command of the session comes after it.
    cdp.post(page, "Fetch.enable", { patterns: [{ urlPattern: "*" }] });
    return new StorageTab(cdp, page);
  }

  /** `o`'s storage in, one site at a time; a site whose doesn't go in goes without. Throws a `NoAnswer` when the
   * browser stopped answering. */
  async put(o: SavedOrigin, until: number): Promise<void> {
    const { cdp, page } = this;
    const doc = new URL("/", o.origin).href;
    const done = new URL(`/.fleetd-restored-${crypto.randomUUID()}`, doc).href;
    const ran = new Promise<"ran">((resolve) => {
      this.hop = { doc, done, page: storagePage(o.items, done), ran: () => resolve("ran") };
    });
    try {
      const navigated = call(cdp, until, page, "Page.navigate", { url: doc }) as Promise<{ errorText?: string }>;
      // Its page ran, or it never will: the site didn't open (its storage stays out) or the browser stopped answering.
      // Once it opened, the same line goes in by DevTools too, whichever comes first: a page that isn't this one (a
      // kept profile's service worker answered for the site) never asks for `done`.
      const opened = navigated.then((n) =>
        n.errorText
          ? "failed"
          : Promise.race([
              ran,
              call(cdp, until, page, "Runtime.evaluate", { expression: storageLine(o.items), returnByValue: true, silent: true }).then(
                () => "ran",
                () => ran,
              ),
            ]),
      );
      await by(Promise.race([ran, opened]), Math.min(until, Date.now() + restoreTiming.callMs), "localStorage");
    } catch (e) {
      if (e instanceof NoAnswer) throw e;
    } finally {
      this.hop = undefined;
    }
  }
}

/** Concurrent tabs used to restore multiple origins' localStorage in parallel. */
const ORIGIN_WORKERS = 4;

/**
 * Each site's localStorage into the browser at once, in tabs made and closed before the agent has the browser. They
 * open at once, each taking the next site as it finishes one: a hosted box's browser is a round trip away, so the
 * restore waits on as few of them, one after another, as it can.
 */
export async function setOrigins(cdp: Cdp, origins: SavedOrigin[], until: number): Promise<void> {
  const todo = toPut(origins);
  if (todo.length === 0) return;
  let nextIdx = 0;
  let fatal: unknown;
  const withTab = async (): Promise<void> => {
    if (fatal !== undefined || Date.now() > until) return;
    const { targetId } = (await call(cdp, until, undefined, "Target.createTarget", { url: "about:blank" })) as { targetId: string };
    let tab: StorageTab | undefined;
    try {
      tab = await StorageTab.on(cdp, targetId, until);
      for (;;) {
        if (fatal !== undefined || Date.now() > until) break;
        const o = todo[nextIdx++];
        if (!o) break;
        await tab.put(o, until).catch((e: unknown) => {
          fatal ??= e;
          throw e;
        });
      }
    } finally {
      tab?.off();
      // Gone before the agent has the browser, however the restore ended: its agent never takes it for its page.
      await closePage(cdp, targetId, Date.now() + restoreTiming.callMs);
    }
  };
  const results = await Promise.allSettled(Array.from({ length: Math.min(ORIGIN_WORKERS, todo.length) }, withTab));
  if (fatal !== undefined) throw fatal;
  const rejected = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
  if (rejected) throw rejected.reason;
}

/** The sites still waiting, and the session that pauses them: what a next holder takes over. No values. */
export type SitesWaiting = { session: string; origins: string[] };

/** Each saved site's storage put in as the site is first opened, by any tab, popup or frame, or by a redirect. */
export class FirstVisits {
  private readonly left: Map<string, SavedOrigin>;
  /** The visits under way: another tab's request to the same site waits for the same. */
  private readonly visiting = new Map<string, Promise<void>>();
  /** Told as a site's storage is in, and its site waits no more. */
  onVisit: (() => void) | undefined;
  /** The tab each site's storage goes in through, one site at a time; none when the browser can't have it so. */
  private readonly tab = Promise.withResolvers<{ page: StorageTab; frame: string } | undefined>();
  private queue: Promise<void> = Promise.resolve();
  private readonly off: () => void;

  private constructor(
    private readonly cdp: Cdp,
    private readonly session: string,
    origins: SavedOrigin[],
  ) {
    this.left = new Map(origins.map((o) => [o.origin, o]));
    this.off = cdp.events((e) => {
      if (e.sessionId === session && e.method === "Fetch.requestPaused") void this.paused(e.params);
    });
  }

  /** Waits for the first visit to each of `origins` from now on; undefined when the browser can't have it so. */
  static async start(cdp: Cdp, origins: SavedOrigin[], until: number): Promise<FirstVisits | undefined> {
    const todo = toPut(origins);
    if (todo.length === 0) return undefined;
    const soon = () => Math.min(until, Date.now() + restoreTiming.callMs);
    let visits: FirstVisits | undefined;
    try {
      const browser = await by(cdp.browserTarget(), soon(), "Target.getTargetInfo");
      if (!browser) return undefined;
      const session = await by(cdp.attach(browser), soon(), "Target.attachToTarget");
      // Listening before anything can pause: a browser taken over has its agent's pages open.
      visits = new FirstVisits(cdp, session, todo);
      const [{ targetId }] = (await Promise.all([
        // Made on that session, a hidden tab goes when the session does.
        call(cdp, until, session, "Target.createTarget", { url: "about:blank", hidden: true }),
        call(cdp, until, session, "Fetch.enable", { patterns: visits.patterns() }),
      ])) as [{ targetId: string }, unknown];
      const [{ targetInfo }, page] = (await Promise.all([
        call(cdp, until, undefined, "Target.getTargetInfo", { targetId }),
        StorageTab.on(cdp, targetId, until),
      ])) as [{ targetInfo?: { type?: string } }, StorageTab];
      if (targetInfo?.type !== "page") {
        visits.tab.resolve({ page, frame: targetId });
        return visits;
      }
      // It would be one of the agent's pages.
      page.off();
      await closePage(cdp, targetId, Date.now() + restoreTiming.callMs);
      await visits.stop();
      return undefined;
    } catch (e) {
      void visits?.stop();
      if (e instanceof NoAnswer) throw e;
      return undefined;
    }
  }

  /** Waits for no site any more. */
  private stop(): Promise<void> {
    this.off();
    this.tab.resolve(undefined);
    return FirstVisits.release(this.cdp, this.session);
  }

  /** Lets go of an earlier holder's `session`: its tab closes, and the browser sends on what it paused. */
  static async release(cdp: Cdp, session: string): Promise<void> {
    await cdp.call(undefined, "Target.detachFromTarget", { sessionId: session }).catch(() => {});
    cdp.releaseSession(session);
  }

  isWaiting(origin: string): boolean {
    return this.left.has(origin);
  }

  waiting(): SitesWaiting {
    return { session: this.session, origins: [...this.left.keys()] };
  }

  /** The requests that wait: for a document of a site still waiting. */
  private patterns() {
    return [...this.left.keys()].map((origin) => ({ urlPattern: `${origin}/*`, resourceType: "Document" }));
  }

  /** A document is asked for from a site: it goes on once the site's storage is in. */
  private async paused(params: Record<string, unknown>): Promise<void> {
    try {
      const { origin } = new URL(String((params.request as { url?: unknown } | undefined)?.url));
      const tab = await this.tab.promise;
      // The tab's own request is the storage going in.
      if (tab && params.frameId !== tab.frame) await (this.visiting.get(origin) ?? this.visit(origin, tab.page));
    } catch {
      // The site opens without, as one whose storage didn't go in at the start does.
    } finally {
      this.cdp.post(this.session, "Fetch.continueRequest", { requestId: params.requestId });
    }
  }

  private visit(origin: string, page: StorageTab): Promise<void> {
    const o = this.left.get(origin);
    if (!o) return Promise.resolve();
    const put = this.queue
      .then(() => page.put(o, Date.now() + restoreTiming.callMs))
      .finally(() => {
        // Once, whatever came of it: from here on the site's storage is the site's own.
        this.left.delete(origin);
        this.visiting.delete(origin);
        this.cdp.post(this.session, "Fetch.enable", { patterns: this.patterns() });
        this.onVisit?.();
      });
    this.visiting.set(origin, put);
    this.queue = put.catch(() => {});
    return put;
  }
}
