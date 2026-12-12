// What the hot-update lab (perf/hot-lab.ts) stands on, without Electron: its staged pages (signed with a key of its
// own), its loopback feed, its withdrawal list, the app's environment, and how it judges what a window shows. Each is
// checked in hot-lab-kit.test.ts in a second or so, so a change to the lab's own assertions or isolation shows there
// before the full run (minutes, on Linux and on a Mac) does.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, watch as watchDir, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";

/** The <meta> a lab page carries its version in. */
export const MARK = "fleetd-lab-page";
/** What a window that loaded the app's own page (no lab page) is said to paint. */
export const APP_OWN = "app's own";

export interface Staged {
  readonly version: string;
  readonly dir: string;
  readonly sha256: string;
}

/** The variables the release's bundle script runs with here: PATH and the lab's key, nothing else of the lab's. */
export const signerEnv = (privateKeyPem: string): Record<string, string> => ({ PATH: process.env["PATH"] ?? "", UPDATES_PRIVATE_KEY_PEM: privateKeyPem });

const bundle = (desktopDir: string, privateKeyPem: string, ...args: Array<string>) =>
  execFileSync(process.execPath, ["scripts/renderer-bundle.ts", ...args], { cwd: desktopDir, encoding: "utf8", env: signerEnv(privateKeyPem) });

/**
 * A built index.html marked as page `version`: a <meta> and a stylesheet of its own (assets/lab-<name>.css, which sets
 * --fleetd-lab-page), so a window mixing two pages' files shows; a `broken` one also loads, after the app's own entry, a
 * module that throws.
 */
export const markIndex = (html: string, version: string, name: string, broken: boolean): string => {
  if (!html.includes("<title>") || !html.includes("</head>")) throw new Error("index.html has no <title> or </head> to mark");
  return html
    .replace("<title>", `<meta name="${MARK}" content="${version}" />\n    <link rel="stylesheet" href="./assets/lab-${name}.css" />\n    <title>`)
    .replace("</head>", broken ? `  <script type="module" src="./assets/lab-broken.js"></script>\n  </head>` : "</head>");
};

export interface StageOptions {
  /** app/desktop: where the release's bundle script runs (it reads the Electron version from its node_modules). */
  readonly desktopDir: string;
  /** The build to stage from: its main and preload (linked, so the same contract) and its renderer (copied). */
  readonly built: string;
  /** The lab's temporary directory. */
  readonly work: string;
  readonly version: string;
  readonly generation: number;
  readonly commit: string;
  readonly privateKeyPem: string;
  readonly broken?: boolean;
}

/** A compatible page, marked (markIndex), packed and signed as the release does it, in `work`/staged-<name>. */
export const stage = (o: StageOptions): Staged => {
  const name = o.version.replace(/[^\w.-]/gu, "_");
  const out = path.join(o.work, `out-${name}`);
  mkdirSync(out);
  for (const part of ["main", "preload"]) symlinkSync(path.join(o.built, part), path.join(out, part));
  cpSync(path.join(o.built, "renderer"), path.join(out, "renderer"), { recursive: true });
  writeFileSync(path.join(out, "renderer", "assets", `lab-${name}.css`), `:root { --fleetd-lab-page: "${o.version}"; }\n`);
  if (o.broken === true) writeFileSync(path.join(out, "renderer", "assets", "lab-broken.js"), `throw new Error("the lab's broken page ${o.version}");\n`);
  const index = path.join(out, "renderer", "index.html");
  writeFileSync(index, markIndex(readFileSync(index, "utf8"), o.version, name, o.broken === true));
  const dir = path.join(o.work, `staged-${name}`);
  bundle(o.desktopDir, o.privateKeyPem, "pack", out, o.version, dir, "--generation", String(o.generation), "--commit", o.commit);
  bundle(o.desktopDir, o.privateKeyPem, "sign", dir);
  const payload = JSON.parse(readFileSync(path.join(dir, "payload.json"), "utf8")) as { sha256: string };
  return { version: o.version, dir, sha256: payload.sha256 };
};

/** Signs a withdrawal list naming `pages` into `feedDir`/renderer-withdrawn.json, as the release would. */
export const withdraw = (o: Pick<StageOptions, "desktopDir" | "work" | "privateKeyPem">, feedDir: string, pages: ReadonlyArray<Staged>) => {
  const list = path.join(o.work, "withdrawn.json");
  writeFileSync(list, JSON.stringify({ withdrawn: pages.map((p) => p.sha256), floor: 0 }));
  bundle(o.desktopDir, o.privateKeyPem, "sign-withdrawn", list, path.join(feedDir, "renderer-withdrawn.json"));
};

/** Puts a staged page's signed files (not its unsigned payload.json) where the feed serves them. */
export const publish = (page: Staged, feedDir: string) => {
  for (const name of readdirSync(page.dir)) if (name !== "payload.json") cpSync(path.join(page.dir, name), path.join(feedDir, name));
};

export interface Feed {
  /** http://127.0.0.1:<port>: loopback, nothing else. */
  readonly url: string;
  /** The bytes it has served. */
  served(): number;
  close(): Promise<void>;
}

/** The feed: `dir`'s files by their bare name (any other path, a 404), on loopback; every byte served counted. */
export const serveFeed = async (dir: string): Promise<Feed> => {
  let served = 0;
  const server = createServer((request, response) => {
    const name = path.basename(new URL(request.url ?? "/", "http://lab").pathname);
    let body: Buffer;
    try {
      body = readFileSync(path.join(dir, name));
    } catch {
      response.writeHead(404).end();
      return;
    }
    served += body.length;
    response.writeHead(200).end(body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address !== "object") throw new Error("the feed has no port");
  return {
    url: `http://127.0.0.1:${String(address.port)}`,
    served: () => served,
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
};
/** Where the app looks for pages while the lab is offline: a loopback port nothing listens on. */
export const NO_FEED = "http://127.0.0.1:9";

/** What the lab adds to the app's environment (perf/app.ts launch): its fixture, its certificate and its feed. */
export const labEnv = (cert: string, feed: string): Record<string, string> => ({ FLEETD_FIXTURE: "sessions-preview", FLEETD_HOT_LAB_CERT: cert, FLEETD_BASE_URL: feed });

/** What a window painted, by both of a page's marks ("app's own" for none): "mixed: …" when they disagree. */
export const paintedOf = (meta: string | null, css: string): string => {
  const m = meta ?? APP_OWN;
  const c = css.trim().replace(/^"|"$/gu, "") || APP_OWN;
  return m === c ? m : `mixed: ${m} / ${c}`;
};

/** What the lab saw of a window at a step. */
export interface Seen {
  readonly painted: string;
  readonly reloaded: boolean;
  readonly blank: boolean;
  /** The text a person sees in it (document.body.innerText), trimmed. */
  readonly text: string;
}
/** Each way a window at `step` fell short of painting `expected`, untouched, with something a person can read. */
export const judge = (step: string, window: string, seen: Seen, expected: string): Array<string> => [
  ...(seen.blank ? [`${step}: ${window} is blank`] : []),
  ...(!seen.blank && seen.text === "" ? [`${step}: ${window} shows no text`] : []),
  ...(seen.reloaded ? [`${step}: ${window} reloaded on its own`] : []),
  ...(seen.painted === expected ? [] : [`${step}: ${window} painted ${seen.painted}, not ${expected}`]),
];
/** Whether the draft is there as typed, and on screen: the composer shown, holding exactly `draft`. */
export const judgeDraft = (step: string, draft: string, value: string | null, visible: boolean): Array<string> => [
  ...(value === draft ? [] : [`${step}: the draft reads ${JSON.stringify(value)}`]),
  ...(visible ? [] : [`${step}: the draft isn't on screen`]),
];

const escape = (s: string) => s.replace(/[.+]/gu, "\\$&");
/** The app's log line (renderer-hot.ts) saying page `version` is in. */
export const pageIn = (version: string) => new RegExp(`The window page ${escape(version)} is in`, "u");
/** The app's log line saying page `version` logged an error on trial and the app went back to its own page. */
export const failedBackToOwn = (version: string) => new RegExp(`The window page ${escape(version)} logged an error; back to the app's own page`, "u");
/** The app's log lines sending page `version` back (a death, a failed load or an error on trial). */
export const rollbacks = (log: string, version: string): Array<string> =>
  log.split("\n").filter((line) => new RegExp(`page ${escape(version)} .*won't be taken again`, "u").test(line));

/**
 * The app's log lines (recovery.ts) where it loaded a window again on its own: its page died, didn't load or hung. One
 * can come before the lab first sees the window, whose next document then looks like its first.
 */
export const recoveries = (log: string): Array<string> =>
  log.split("\n").filter((line) => /The window's page (died|didn't load|stopped responding)/u.test(line));

/** The page store's state.json (renderer-store.ts), as far as the lab reads it. */
export interface StoreState {
  readonly active: string | null;
  readonly confirmed: boolean;
  readonly revoked: ReadonlyArray<string>;
}
/** Whether the store's page (or `key`, a directory name) is page `p`'s: keyOf ends with the archive's SHA-256's first 16. */
export const isPage = (key: string | null, p: Staged) => key !== null && key.endsWith(`-${p.sha256.slice(0, 16)}`);

/** Waits, woken by writes to `file`'s directory, for `test` to hold of its text; rejects after `timeoutMs`. */
export const until = (file: string, test: (text: string) => boolean, what: string, timeoutMs: number): Promise<void> => {
  const dir = path.dirname(file);
  mkdirSync(dir, { recursive: true });
  return new Promise((resolve, reject) => {
    const check = () => {
      if (!existsSync(file) || !test(readFileSync(file, "utf8"))) return;
      done();
      resolve();
    };
    const watcher = watchDir(dir, check);
    const timer = setTimeout(() => {
      done();
      reject(new Error(`no ${what} within ${String(timeoutMs)} ms`));
    }, timeoutMs);
    const done = () => {
      watcher.close();
      clearTimeout(timer);
    };
    check();
  });
};
/** Waits for the store's state.json in `store` to satisfy `test`. */
export const stored = (store: string, test: (s: StoreState) => boolean, what: string, timeoutMs: number) =>
  until(
    path.join(store, "state.json"),
    (text) => {
      try {
        return test(JSON.parse(text) as StoreState);
      } catch {
        return false;
      }
    },
    what,
    timeoutMs,
  );
