import type { Named } from "../settings/namedServers";
import { GOOGLE_MARK, TAILSCALE_MARK } from "./logos";
import { initialOf } from "./model";
import c from "./connections.module.css";

function Logo({ id, mark, className }: { id: string; mark: Named["mark"]; className: string | undefined }) {
  return (
    <svg viewBox={mark.viewBox} className={className} data-mark={id} aria-hidden>
      {mark.paths.map(({ d, fill }) => (
        <path key={d} d={d} fill={fill} />
      ))}
    </svg>
  );
}

export function Mark({ entry }: { entry: Named }) {
  return <Logo id={entry.id} mark={entry.mark} className={c.mark} />;
}

/** `large`: beside a title. */
export function GoogleMark({ large = false }: { large?: boolean }) {
  return <Logo id="google" mark={GOOGLE_MARK} className={large ? c.titleMark : c.mark} />;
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
