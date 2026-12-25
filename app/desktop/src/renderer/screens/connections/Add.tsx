// Everything a workspace can connect, and the page that adds it. The page is the window's own (ConnectionsSheet.tsx),
// opened by Add beside the title: a search field and the services in short groups, under the list's own two titles, or
// by what they are for once there are many. A service that keeps several accounts stays after its first one is
// connected, and adds another. With nothing connected yet, this is the window.
import { KeyRound, Plug } from "lucide-react";
import { useState, type ReactNode } from "react";
import type { McpServer } from "../../../shared/contracts";
import { Truncate } from "../../ui";
import { errorText } from "../settings/hub";
import { NAMED, accountsOf, namedInput, type Named } from "../settings/namedServers";
import { canConnect } from "../settings/tailscaleModel";
import type { Tailnet } from "../settings/Tailscale";
import { found, type Findable } from "./find";
import { GOOGLE_APPS } from "./google";
import { AppMark, GithubLogo, GoogleMark, Mark, TailscaleMark } from "./marks";
import { Tile, type Data } from "./rows";
import { requestOf } from "./signInModel";
import { useSave } from "./work";
import c from "./connections.module.css";

export const USES = "Your bots can use";
export const MESSAGES = "Can message your bots";
export const DEVELOPERS = "For developers";
/** From this many services on, they are grouped by what they are for. */
const MANY = 12;

/** Something to connect. */
export interface Addable extends Findable {
  readonly id: string;
  readonly mark: ReactNode;
  readonly name: string;
  /** Its button's name to assistive tech, where "Connect <name>" isn't it. */
  readonly label?: string;
  /** What it is for, on hover. */
  readonly what: string;
  /** It has an account already, and takes another. */
  readonly again?: true;
  readonly busy?: boolean;
  readonly group: string;
  readonly onAdd: () => void;
  readonly data?: Data;
}

/** What went wrong with the last try, and which service it was. */
export interface AddProblem {
  readonly id: string;
  readonly text: string;
}

interface AddProps {
  readonly team: ReadonlyArray<McpServer>;
  /** Google's: not offered here, its first account, or another beside it. */
  readonly google: "no" | "first" | "another";
  readonly tailnet: Tailnet;
  readonly admin: boolean;
  /** A cloud workspace's outside apps; `manage`: whether this person makes keys. */
  readonly connector: { readonly manage: boolean } | null;
  /** GitHub's, while nobody has connected it. */
  readonly onGithub: (() => void) | undefined;
  readonly onGoogle: () => void;
  readonly onSaved: (server: McpServer, entry: Named) => void;
  readonly onAnother: (entry: Named) => void;
  readonly onTailscale: () => void;
  readonly onCustom: () => void;
  readonly onApps: () => void;
  readonly onAgent: () => void;
}

/** Everything that can be added here, and what went wrong with the last try. */
export function useAddables(props: AddProps): { items: ReadonlyArray<Addable>; problem: AddProblem | null } {
  const { team, tailnet, admin } = props;
  const save = useSave();
  const [busy, setBusy] = useState<string | null>(null);
  const [problem, setProblem] = useState<AddProblem | null>(null);
  const connect = (entry: Named) => {
    if (busy !== null) return;
    setBusy(entry.id);
    setProblem(null);
    save(requestOf(namedInput(entry, { kind: "global" }, team.map((s) => s.name))))
      .then((saved) => props.onSaved(saved, entry), (e: unknown) => setProblem({ id: entry.id, text: `${entry.label} didn't connect. ${errorText(e)}` }))
      .finally(() => setBusy(null));
  };
  const state = tailnet.state;
  const tailscale = () => {
    if (state === undefined) return;
    setProblem(canConnect(state) || state.problem === undefined ? null : { id: "tailscale", text: state.problem });
    if (!canConnect(state)) return;
    tailnet.connect();
    props.onTailscale();
  };
  const services: Omit<Addable, "group" | "words">[] = NAMED.map((n) => {
    const again = accountsOf(n, team).length > 0;
    return {
      id: n.id,
      mark: <Mark entry={n} />,
      name: n.label,
      what: n.what,
      busy: busy === n.id,
      ...(again
        ? { again, label: `Add another ${n.label} account`, onAdd: () => props.onAnother(n) }
        : { onAdd: () => connect(n), data: { "data-named": n.id, "data-state": "add" } }),
    };
  });
  const google = { id: "google", mark: <GoogleMark />, name: "Google", what: GOOGLE_APPS, onAdd: props.onGoogle };
  if (props.google === "first") services.unshift({ ...google, data: { "data-named": "google", "data-state": "add" } });
  if (props.google === "another") services.unshift({ ...google, again: true, label: "Add another Google account" });
  if (props.onGithub !== undefined) services.unshift({ id: "github", mark: <GithubLogo />, name: "GitHub", what: "The repositories your bots work on", onAdd: props.onGithub });
  const kindOf = (id: string): string => NAMED.find((n) => n.id === id)?.kind ?? "Documents";
  const many = services.length > MANY;
  const grouped = services.map((s) => ({ ...s, group: many ? kindOf(s.id) : USES }));
  const kinds = [...new Set(grouped.map((s) => s.group))];
  const items: Omit<Addable, "words">[] = [
    ...kinds.flatMap((k) => grouped.filter((s) => s.group === k)),
  ];
  if (props.connector !== null) {
    items.push({ id: "apps", mark: <AppMark name="Claude" />, name: "Claude or ChatGPT", label: "Connect Claude or ChatGPT", what: "Message your bots from your AI app", group: MESSAGES, onAdd: props.onApps });
    if (props.connector.manage) items.push({ id: "agent", mark: <KeyRound />, name: "Your own agent", label: "Connect your own agent", what: "Let it message your bots", group: MESSAGES, onAdd: props.onAgent });
  }
  // Last, after what anyone may want.
  if (admin && state?.status === "off")
    items.push({ id: "tailscale", mark: <TailscaleMark />, name: "Tailscale", what: "Reach your private network", group: DEVELOPERS, busy: tailnet.busy, onAdd: tailscale, data: { "data-tailscale": "off" } });
  items.push({ id: "custom", mark: <Plug />, name: "Custom MCP", label: "Add a custom MCP", what: "Any other tool, by its address", group: DEVELOPERS, onAdd: props.onCustom });
  return { items: items.map((i) => ({ ...i, words: [i.name, i.id === "google" ? i.what : undefined] })), problem: problem ?? (state?.status === "off" && tailnet.problem !== null ? { id: "tailscale", text: tailnet.problem } : null) };
}

/** Under the tiles, so none moves. */
export function WentWrong({ problem }: { problem: AddProblem }) {
  return (
    <div className={c.addProblem} role="alert">
      <Truncate size="sm" lines={2}>{problem.text}</Truncate>
    </div>
  );
}

/** Some of them under the list: a few while it is still short, so the window isn't bare, or what a search of it finds. */
export function More({ title, items, problem }: { title: string; items: ReadonlyArray<Addable>; problem: AddProblem | null }) {
  return items.length === 0 ? null : (
    <section className={c.group}>
      <h3 className={c.section}>{title}</h3>
      <ul className={c.tiles} aria-label={title}>
        {items.map((i) => (
          <Tile key={i.id} {...i} onClick={i.onAdd} />
        ))}
      </ul>
      {problem === null || !items.some((i) => i.id === problem.id) ? null : <WentWrong problem={problem} />}
    </section>
  );
}

/** The services as tiles in their groups. What went wrong is said under them, so none moves. */
export function AddPage({ items, problem, query, alone }: { items: ReadonlyArray<Addable>; problem: AddProblem | null; query: string; alone: boolean }) {
  const hits = found(items, query);
  // Never a dead end: what isn't among them is added by its address.
  const shown = hits.length > 0 ? hits : items.filter((i) => i.id === "custom");
  return (
    <>
      <div className={`${c.body} ${c.list} ${alone && items.length <= MANY ? c.alone : ""}`} data-body="">
        {hits.length > 0 ? null : (
          <p className={c.nothing} role="status">
            No service here is called “{query.trim()}”. Add it by its address.
          </p>
        )}
        {[...new Set(shown.map((i) => i.group))].map((group) => (
          <section key={group} className={c.group}>
            {hits.length > 0 ? <h3 className={c.section}>{group}</h3> : null}
            <ul className={c.tiles} aria-label={group}>
              {shown
                .filter((i) => i.group === group)
                .map((i) => (
                  <Tile key={i.id} {...i} said={alone && items.length <= MANY} onClick={i.onAdd} />
                ))}
            </ul>
          </section>
        ))}
      </div>
      {problem === null ? null : <WentWrong problem={problem} />}
    </>
  );
}
