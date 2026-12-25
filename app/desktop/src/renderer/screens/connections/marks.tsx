import { GithubMark } from "../github/GithubMark";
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

export function GithubLogo() {
  return (
    <span className={c.mark} data-mark="github">
      <GithubMark />
    </span>
  );
}

export function GoogleMark() {
  return <Logo id="google" mark={GOOGLE_MARK} className={c.mark} />;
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

/** The outside apps with a mark of their own, by the name they sign in with. */
const APPS: Readonly<Record<string, string>> = { claude: "claude", "claude code": "claude", chatgpt: "openai", codex: "openai", grok: "xai" };

export function AppMark({ name }: { name: string }) {
  const company = APPS[name.toLowerCase()];
  return company === undefined ? <Monogram name={name} /> : <span className={c.appMark} data-app={company} aria-hidden />;
}
