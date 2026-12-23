// The light that passes through the working row's words (WakeRow.tsx), the one soft shimmer in the app (ui/DESIGN.md).
// The words are drawn once, in full voice, under a thin veil of the page's own colour that quiets them to the row's
// grey. The light is a soft-edged gap in the veil: it slides across, and the letters under it come up to full voice
// and settle again, never thicker, blurred or paler than at rest. One layer's transform is all that moves, which the
// compositor runs without the page's own thread styling or painting anything.
// The lights follow each other on one clock (the page's) at one calm speed, whatever the words: new words come in
// under the light where it is and nothing starts over, and a long line may hold the next light before the last has left.
// Once a light is past the last letter no frame is drawn until the next comes, and none comes while you type, so no key
// waits for its frame. Where the veil isn't shown (reduced motion, under a modal, no GPU: shimmer.module.css) no light
// runs and the words are the row's plain grey.
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { awake, typing } from "../../ui";
import s from "./shimmer.module.css";

// The light's whole look, for the desktop and the web (the phone's: app/mobile/src/ui/Shimmer.tsx).
/** How often a light comes: it takes about 0.9 s through "Thinking", then a rest. */
const EVERY_MS = 2700;
/** The light's width, CSS px, and how fast it goes, px/s. */
const BEAM = 94;
const SPEED = 130;
/** How far apart the lights are. */
const APART = (SPEED * EVERY_MS) / 1000;
/** How often it moves on, a second: too little at a time to see on an edge this soft, even on any display, and half
 * the frames of a smooth slide or fewer. */
const FPS = 30;

export function Shimmer({ children }: { children: ReactNode }) {
  const veil = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    let timer: number | undefined;
    let running: Animation | undefined;
    let last = 0;
    const tick = () => {
      const now = performance.now();
      const start = Math.floor(now / EVERY_MS) * EVERY_MS;
      const width = veil.current?.parentElement?.offsetWidth ?? 0;
      const past = start + ((width + BEAM) / SPEED) * 1000;
      // A long line's next light is a new one too: while you type it stops where the two meet, with nothing to see jump.
      const waits = start !== last && typing();
      last = start;
      if (width === 0 || now >= past || !awake() || waits) {
        running?.cancel();
        running = undefined;
      } else if (running === undefined && veil.current && !typing()) {
        running = veil.current.animate([{ transform: "translateX(0)" }, { transform: `translateX(${String(APART)}px)` }], {
          duration: EVERY_MS,
          iterations: Infinity,
          easing: `steps(${String((FPS * EVERY_MS) / 1000)})`,
        });
        running.startTime = start;
      }
      // Looked at again once this light is past the words (longer by then, it has further to go), or the next comes.
      const next = start + EVERY_MS;
      timer = window.setTimeout(tick, (running === undefined ? next : Math.min(past, next)) - now + 1);
    };
    tick();
    return () => {
      window.clearTimeout(timer);
      running?.cancel();
    };
  }, []);
  return (
    <span className={s.shimmer} data-shimmer style={{ "--beam": `${String(BEAM)}px`, "--apart": `${String(APART)}px` } as CSSProperties}>
      <span className={s.words}>{children}</span>
      <span className={s.glass} aria-hidden>
        <span ref={veil} className={s.veil} />
      </span>
    </span>
  );
}
