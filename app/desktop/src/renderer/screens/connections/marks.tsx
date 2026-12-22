import type { Named } from "../settings/namedServers";
import { TAILSCALE_MARK } from "./logos";
import { initialOf } from "./model";
import c from "./connections.module.css";

export function Mark({ entry }: { entry: Named }) {
  return (
    <svg viewBox={entry.mark.viewBox} className={c.mark} data-mark={entry.id} aria-hidden>
      {entry.mark.paths.map(({ d, fill }) => (
        <path key={d} d={d} fill={fill} />
      ))}
    </svg>
  );
}

export function TailscaleMark() {
  return (
    <svg viewBox={TAILSCALE_MARK.viewBox} className={c.mark} data-mark="tailscale" fill="light-dark(#1e1e1f, #fff)" aria-hidden>
      <path d={TAILSCALE_MARK.solid} />
      <path d={TAILSCALE_MARK.faint} fillOpacity={0.4} />
    </svg>
  );
}

/** A custom MCP's initial, drawn by CSS from its attribute: a mark, not words, so the strip's overlap holds no text. */
export function Monogram({ name }: { name: string }) {
  return <span className={c.monogram} data-initial={initialOf(name)} aria-hidden />;
}
