// How fast the phone starts and opens a chat, measured on a simulator: a build made with EXPO_PUBLIC_FLEETD_PERF=1
// keeps each moment below (epoch ms, the simulator's clock, which is its Mac's) in open-perf.json in the app's
// documents, read back with `xcrun simctl get_app_container`. Any other build keeps nothing: Metro inlines the value,
// and each mark is a no-op.
//   js       this module ran, among the bundle's first (`bundleMs`: how long after the bundle began)
//   start    every module had run (index.ts)
//   vault    the paired workspace was read from secure storage (App.tsx)
//   session  the workspace's session started, with what the cache kept (App.tsx)
//   list     the chats list first drew rows
//   splash   the splash screen went, showing the app
//   live     the link to the workspace went live
//   tap      a chat was tapped in the list
//   shown    the opened chat first drew messages (`cached`: the ones it held, before its page)
//   page     the opened chat drew its newest page from the workspace
//   call     a chat_history answer: how long it took and how big it was
//   send     a message was sent
//   bubble   the chat drew it, on its way
export const perfOn = process.env.EXPO_PUBLIC_FLEETD_PERF === "1";

type Mark = { readonly at: number; readonly name: string } & Readonly<Record<string, unknown>>;
const marks: Mark[] = [];
let writing = false;
let again = false;

const write = (): void => {
  if (writing) {
    again = true;
    return;
  }
  writing = true;
  // Loaded only in a measuring build, so what imports this (the session) stays free of native modules in its tests.
  const { File, Paths } = require("expo-file-system") as typeof import("expo-file-system");
  void new File(Paths.document, "open-perf.json")
    .write(JSON.stringify(marks))
    .catch(() => undefined)
    .finally(() => {
      writing = false;
      if (!again) return;
      again = false;
      write();
    });
};

declare const __BUNDLE_START_TIME__: number | undefined;

export const perfMark = (name: string, data?: Readonly<Record<string, unknown>>): void => {
  if (!perfOn) return;
  marks.push({ ...data, at: Date.now(), name });
  write();
};

if (perfOn) perfMark("js", { bundleMs: typeof __BUNDLE_START_TIME__ === "number" ? Math.round(performance.now() - __BUNDLE_START_TIME__) : undefined, origin: performance.timeOrigin });
