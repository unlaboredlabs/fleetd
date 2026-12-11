// The hub admin's setup guide: the steps the hub serves (setup_list), the same ones `fleetd init` walks, as three:
// Connect a model, Connect GitHub, Pick a repo (the workspace's own steps go first while not done). The rest (1Password,
// people, a Mac) waits folded under More. #/setup is the first run, and Settings › Workspace › Setup guide opens it
// again any time: the welcome, the steps with one open beside them, and the end. Settings has no second form of any
// step: the model and GitHub steps hold the very controls of their own pages (./accounts.tsx: the companies on
// Settings › AI, GitHub's App) and nothing else, no guide or commands; the others link to where their result lives
// (Workspace › Machines, › People, …). Each step's status is the hub's, read from its checks; Test runs that step's
// checks now (setup_test). Only owners and admins see any of it.

import { Check, ChevronRight } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import type { SetupListOutput, SetupNeed, SetupStatus } from "../../../shared/contracts";
import { lacksTool } from "../../src/data/errors";
import { CallError, callKey } from "../../src/data/queries";
import { settingsPath } from "../../../shared/settingsPages";
import { useCloudTeam, useDataLayer, useHub, useToolQuery } from "../../src/data/react";
import { Button, Text, cx } from "../../ui";
import { useHubRole, useServes } from "../admin/role";
import { errorText, useRefetch } from "../settings/hub";
import { revealNext } from "../settings/search";
import { navigate } from "../shell/navigation";
import { GuideParts, Part } from "./Guide";
import { isRequiredLeft, leftLine, needWords, placesOf, requiredLeft, splitSteps, statusWords, testMs, type SetupStep } from "./steps";
import { useProjects } from "../settings/parts";
import { stepControls } from "./accounts";
import s from "./setup.module.css";

const noInput = {};

const go = (view: string | null) => {
  window.location.hash = view === null ? "#/setup" : `#/setup/${view}`;
};

type Steps = { readonly steps: ReadonlyArray<SetupStep> } | { readonly problem: string; readonly old: boolean } | null;

/**
 * Asks the hub for its steps again each time a setup view opens: what was saved elsewhere meanwhile (Settings › Your
 * accounts, `fleetd init`) shows at once, rather than at the doctor's next run.
 */
export function useFreshSetup(enabled = true) {
  const refetch = useRefetch();
  useEffect(() => {
    if (enabled) refetch(["setup_list"]);
  }, [enabled, refetch]);
}

/** The hub's steps; null while they load. None on fleetd cloud, which has no setup of its own: its accounts stay. */
export function useSetupSteps(): Steps {
  const served = useServes("setup_list");
  useFreshSetup(served);
  const query = useToolQuery("setup_list", noInput, { enabled: served });
  if (!served) return { steps: [] };
  if (query.data !== undefined) return { steps: query.data.steps };
  if (query.error === null) return null;
  return { problem: errorText(query.error), old: query.error instanceof CallError && lacksTool(query.error.error) };
}

/** Keeps a step the hub just answered with (Test) in the list, so every view of it agrees at once. */
function useKeep(): (step: SetupStep) => void {
  const data = useDataLayer();
  return (step) =>
    data.queryClient.setQueryData<SetupListOutput>(callKey("setup_list", noInput), (list) => {
      if (list === undefined) return list;
      const steps = list.steps.map((st) => (st.id === step.id ? step : st));
      return { ...list, steps, requiredLeft: requiredLeft(steps) };
    });
}

export function SetupScreen({ view }: { view: string | null }) {
  const role = useHubRole();
  const steps = useSetupSteps();
  if (!role.administers && !role.pending) return <Note screen="setup.denied" text="Setting up the workspace is for its owners and admins." />;
  // The page's own frame while it loads, never a blank pane.
  if (role.pending || steps === null) return <Frame line="Loading…" screen="setup.loading" />;
  if ("problem" in steps) return <Note screen="setup.error" text={steps.old ? "This workspace is too old for guided setup. Update fleetd on the workspace first." : steps.problem} />;
  if (view === "welcome") return <Welcome steps={steps.steps} />;
  if (view === "done") return <Done steps={steps.steps} />;
  return (
    <Frame line={leftLine(requiredLeft(steps.steps))}>
      <SetupSteps steps={steps.steps} open={view} onOpen={go} onEnd={() => go("done")} />
    </Frame>
  );
}

/** The guide's page: its title and one line, then the steps; loading, a faint rail where they go. */
function Frame({ line, screen = "setup", children }: { line: string; screen?: string; children?: ReactNode }) {
  return (
    <div className={s.screen} data-screen={screen}>
      <div className={s.wide}>
        <header className={s.head}>
          <Text as="h1" size="lg" strong>
            Set up fleetd
          </Text>
          <Text as="p" size="sm" tone="quiet">
            {line}
          </Text>
        </header>
        {children ?? (
          <div className={s.split} aria-hidden>
            <div className={s.rail}>
              {[0, 1, 2].map((n) => (
                <span key={n} className={s.ghost} />
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function Note({ screen, text }: { screen: string; text: string }) {
  return (
    <div className={s.screen} data-screen={screen}>
      <div className={s.narrow}>
        <Text tone="quiet">{text}</Text>
      </div>
    </div>
  );
}

/** A row of the rail or of a summary: a hub's step, or the guide's own Pick a repo. */
type Item = { readonly id: string; readonly title: string; readonly status: SetupStatus; readonly failing?: boolean | undefined; readonly need?: SetupNeed | undefined };

const REPO = "repo";

/** Pick a repo: done once the workspace has a bot; undefined until its bots are known. */
function useRepoItem(): Item {
  const projects = useProjects();
  return { id: REPO, title: "Pick a repo", status: (projects?.length ?? 0) > 0 ? "done" : "todo" };
}

/** The steps the guide walks, Pick a repo last, and the rest under More. */
function useItems(steps: ReadonlyArray<SetupStep>): { main: Item[]; more: SetupStep[] } {
  const repo = useRepoItem();
  const { main, more } = splitSteps(steps);
  return { main: [...main, repo], more };
}

function StatusWord({ item }: { item: Item }) {
  const words = statusWords(item.status);
  if (words === undefined) return null;
  const tone = item.status === "done" ? "success" : item.status === "look" ? (item.failing === true ? "danger" : "warning") : "faint";
  return (
    <Text size="xs" tone={tone} className={s.status}>
      {words}
    </Text>
  );
}

/**
 * The steps down the left, More's folded under them, and the open one beside them: `open` names it, else the first
 * not done. `onEnd` is Continue past the last step.
 */
function SetupSteps({ steps, open, onOpen, onEnd }: { steps: ReadonlyArray<SetupStep>; open: string | null; onOpen: (id: string) => void; onEnd: () => void }) {
  const { main, more } = useItems(steps);
  // With none named, the first not done when the steps came: it stays open when its Test passes.
  const [first] = useState(() => main.find((it) => it.status !== "done")?.id);
  const named = open === null ? undefined : [...main, ...more].find((it) => it.id === open);
  const shown = named ?? main.find((it) => it.id === first) ?? main[0];
  if (shown === undefined) return null;
  const step = steps.find((st) => st.id === shown.id);
  const n = main.indexOf(shown);
  const later = main.slice(n + 1).find((it) => it.status !== "done");
  const onward = () => (later !== undefined ? onOpen(later.id) : onEnd());
  return (
    <div className={s.split}>
      <StepRail main={main} more={more} open={shown.id} onOpen={onOpen} />
      {step === undefined ? (
        <RepoPane key={REPO} item={shown} n={n} of={main.length} onEnd={onEnd} />
      ) : (
        <StepPane key={step.id} step={step} n={n} of={main.length} last={later === undefined} onward={onward} />
      )}
    </div>
  );
}

function RailRow({ item, open, onOpen, need = false }: { item: Item; open: string; onOpen: (id: string) => void; need?: boolean }) {
  return (
    <li>
      <button
        type="button"
        className={cx(s.railRow, item.id === open && s.railOpen, item.status === "done" && s.railDone)}
        aria-current={item.id === open ? "step" : undefined}
        data-step={item.id}
        onClick={() => onOpen(item.id)}
      >
        <span className={s.railTitle}>{item.title}</span>
        {item.status === "todo" ? (
          need && item.need !== undefined ? (
            <Text size="xs" tone="faint" className={s.status}>
              {needWords(item.need)}
            </Text>
          ) : null
        ) : (
          <StatusWord item={item} />
        )}
      </button>
    </li>
  );
}

function StepRail({ main, more, open, onOpen }: { main: ReadonlyArray<Item>; more: ReadonlyArray<SetupStep>; open: string; onOpen: (id: string) => void }) {
  // Folded unless the open step is one of them.
  const [unfolded, setUnfolded] = useState(() => more.some((st) => st.id === open));
  return (
    <nav className={s.rail} aria-label="Setup steps">
      <ol className={s.railList}>
        {main.map((it) => (
          <RailRow key={it.id} item={it} open={open} onOpen={onOpen} />
        ))}
      </ol>
      {more.length === 0 ? null : (
        <section className={s.railGroup}>
          <button type="button" className={s.moreToggle} aria-expanded={unfolded} onClick={() => setUnfolded(!unfolded)}>
            <ChevronRight size={14} className={s.chevron} data-open={unfolded ? "" : undefined} aria-hidden />
            More
          </button>
          {unfolded ? (
            <ul className={s.railList}>
              {more.map((st) => (
                <RailRow key={st.id} item={st} open={open} onOpen={onOpen} need />
              ))}
            </ul>
          ) : null}
        </section>
      )}
    </nav>
  );
}
/** A step's Test: runs its checks now (setup_test) and keeps the hub's answer in the list. */
function useTest(step: SetupStep) {
  const data = useDataLayer();
  const keep = useKeep();
  const refetch = useRefetch();
  const [busy, setBusy] = useState(false);
  const [tested, setTested] = useState<{ ok: boolean; text: string } | null>(null);
  const run = async () => {
    setBusy(true);
    const out = await data.call("setup_test", { step: step.id }, { timeoutMs: testMs(step) });
    setBusy(false);
    // GitHub's Test runs the App's own on the hub, so the App's controls in this step ask again.
    if (step.id === "github") refetch(["github_app_get"]);
    if (!out.ok) {
      setTested({ ok: false, text: out.error.message });
      return;
    }
    keep(out.output.step);
    setTested({ ok: out.output.step.status === "done", text: out.output.step.said ?? "Nothing answered for this step yet." });
  };
  return { busy, tested, run };
}

/** The steps their own page in the app does: Workspace › Machines adds a computer, › People invites someone. */
const IN_APP: ReadonlySet<string> = new Set(["machines", "people"]);

/**
 * What a step asks for: what its checks say, then either the hub's account it sets up (`account`: the same controls
 * as on its own page in Settings, each with its own Test, and nothing else), or the page that does it (`IN_APP`), or its
 * numbered parts and where its result is saved; then its Test.
 */
function StepBody({ step, test, account }: { step: SetupStep; test: ReturnType<typeof useTest>; account?: ReactNode }) {
  const hub = useHub();
  const places = placesOf(step, hub.cloud === true);
  const opens = places.map((place) => (
    <Button
      key={place.label}
      onClick={() => {
        revealNext(place.reveal ?? null);
        navigate({ ...place.screen, at: hub.id });
      }}
    >
      {place.label}
    </Button>
  ));
  // A step its page in the app does (a machine, an invite) opens that page, not the commands that do it in a terminal.
  const inApp = IN_APP.has(step.id) && places.length > 0;
  if (account !== undefined) {
    return (
      <>
        <Said step={step} />
        {account}
      </>
    );
  }
  return (
    <>
      <Said step={step} />

      {inApp ? null : <GuideParts parts={step.parts} />}

      {inApp ? (
        <div className={s.links}>{opens}</div>
      ) : places.length === 0 && step.fieldsNote === undefined ? null : (
        <Part n={step.parts.length + 1} title="Save it in fleetd">
          {step.fieldsNote === undefined ? null : (
            <Text as="p" size="sm" tone="quiet">
              {step.fieldsNote}
            </Text>
          )}
          {places.length === 0 ? null : <div className={s.links}>{opens}</div>}
        </Part>
      )}

      {step.test === undefined ? null : (
        <div className={s.test}>
          <Button onClick={() => void test.run()} disabled={test.busy}>
            {test.busy ? "Testing…" : "Test"}
          </Button>
          <Text size="sm" tone="quiet">
            {step.test}
          </Text>
          {test.tested === null ? null : (
            <Text as="p" size="sm" tone={test.tested.ok ? "success" : "danger"} className={s.tested}>
              {test.tested.ok ? <Check size={14} aria-hidden /> : null} {test.tested.text}
            </Text>
          )}
        </div>
      )}
    </>
  );
}

/** Where a step sits: "Step 2 of 3" among the guide's, else when it is needed (a step under More). */
const placeWords = (n: number, of: number, need?: SetupNeed): string =>
  n >= 0 ? `Step ${String(n + 1)} of ${String(of)}` : need === undefined ? "" : needWords(need);

/** `n`: its place among the guide's steps, -1 for one under More; `last`: no step of the guide is left after it. */
function StepPane({ step, n, of, last, onward }: { step: SetupStep; n: number; of: number; last: boolean; onward: () => void }) {
  const test = useTest(step);
  // The model and GitHub are done right here, with the same controls as their pages in Settings.
  const account = stepControls(step.id);
  const label =
    step.status === "done" ? (last ? "Finish" : "Continue") : isRequiredLeft(step) ? "Continue anyway" : step.need.kind === "required" ? "Continue" : "Skip for now";
  return (
    <article className={s.pane} aria-labelledby="setup-step-title" data-step={step.id}>
      <Text as="p" size="xs" tone="quiet">
        {placeWords(n, of, step.need)}
      </Text>
      <Text as="h2" size="lg" strong id="setup-step-title">
        {step.title}
      </Text>
      <Text as="p" tone="quiet">
        {step.why}
      </Text>
      <StepBody step={step} test={test} account={account} />

      <footer className={s.foot}>
        <span />
        <Button variant={step.status === "done" ? "primary" : "secondary"} onClick={onward} disabled={test.busy}>
          {label}
        </Button>
      </footer>
    </article>
  );
}

/** Pick a repo: a bot for one of the person's repos, made on the Add a bot page; done once there is one. */
function RepoPane({ item, n, of, onEnd }: { item: Item; n: number; of: number; onEnd: () => void }) {
  const projects = useProjects() ?? [];
  const done = item.status === "done";
  return (
    <article className={s.pane} aria-labelledby="setup-step-title" data-step={REPO}>
      <Text as="p" size="xs" tone="quiet">
        {placeWords(n, of)}
      </Text>
      <Text as="h2" size="lg" strong id="setup-step-title">
        {item.title}
      </Text>
      <Text as="p" tone="quiet">
        A bot works on one of your repos. Its lead reads the repo first, then says hello.
      </Text>
      {done ? (
        <Text as="p" size="sm" tone="success">
          {projects.length === 1 ? `Done: ${projects[0]?.title ?? "your bot"} is set up.` : `Done: ${String(projects.length)} bots are set up.`}
        </Text>
      ) : null}
      <span>
        <Button variant={done ? "secondary" : "primary"} onClick={() => (window.location.hash = "#/projects/add")}>
          {done ? "Add another bot" : "Pick a repo"}
        </Button>
      </span>
      <footer className={s.foot}>
        <span />
        <Button variant={done ? "primary" : "secondary"} onClick={onEnd}>
          {done ? "Finish" : "Skip for now"}
        </Button>
      </footer>
    </article>
  );
}

/** What the step's checks say: the way in use when done, and why it wants a look. */
function Said({ step }: { step: SetupStep }) {
  if (step.status === "done") {
    return (
      <Text as="p" size="sm" tone="success">
        {step.way === undefined ? step.said : `Done with ${step.way}. ${step.said ?? ""}`}
      </Text>
    );
  }
  if (step.status !== "look" || step.said === undefined) return null;
  return (
    <Text as="p" size="sm" tone={step.failing === true ? "danger" : "warning"}>
      {step.said}
    </Text>
  );
}

/** The first run on a new hub: what setup is and its three steps; the rest waits under More. */
export function Welcome({ steps }: { steps: ReadonlyArray<SetupStep> }) {
  const { main } = useItems(steps);
  return (
    <div className={s.screen} data-screen="setup.welcome">
      <div className={s.narrow}>
        <Text as="h1" size="xl" strong>
          Your workspace is running
        </Text>
        <Text as="p" tone="quiet">
          {main.length === 3 ? "Three steps, each checked as you go." : `${String(main.length)} steps, each checked as you go.`}
        </Text>
        <StepSummary items={main} />
        <div className={s.welcomeFoot}>
          <Button variant="primary" size="md" onClick={() => go(null)}>
            Start setup
          </Button>
        </div>
      </div>
    </div>
  );
}

/** A line a step, its state at the right. */
function StepSummary({ title, items }: { title?: string; items: ReadonlyArray<Item> }) {
  return (
    <section className={s.summary}>
      {title === undefined ? null : (
        <Text as="h2" size="xs" tone="faint" className={s.railHead}>
          {title}
        </Text>
      )}
      <ul className={s.summaryList}>
        {items.map((it) => (
          <li key={it.id} className={s.summaryRow}>
            <Text size="sm" strong={it.status !== "done"} tone={it.status === "done" ? "quiet" : "default"}>
              {it.title}
            </Text>
            <StatusWord item={it} />
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The end: the guide's steps and where they stand; what waits for later stays under the guide's More. */
function Done({ steps }: { steps: ReadonlyArray<SetupStep> }) {
  const cloud = useCloudTeam();
  const { main } = useItems(steps);
  const left = requiredLeft(steps);
  const bot = main.find((it) => it.id === REPO)?.status === "done";
  return (
    <div className={s.screen} data-screen="setup.done">
      <div className={s.narrow}>
        <Text as="h1" size="xl" strong>
          {left === 0 ? "fleetd is ready" : "Almost there"}
        </Text>
        <Text as="p" tone="quiet">
          {left === 0
            ? `${bot ? "Say hi to your bot's lead." : "Add a bot and say hi to its lead."} The rest waits under More in ${settingsPath(cloud, "Setup guide")}.`
            : leftLine(left)}
        </Text>
        <StepSummary items={main} />
        <div className={s.welcomeFoot}>
          {left > 0 ? (
            <Button variant="primary" size="md" onClick={() => go(steps.find(isRequiredLeft)?.id ?? null)}>
              Back to setup
            </Button>
          ) : bot ? (
            <Button variant="primary" size="md" onClick={() => (window.location.hash = "#/")}>
              Open fleetd
            </Button>
          ) : (
            <Button variant="primary" size="md" onClick={() => (window.location.hash = "#/projects/add")}>
              Add a bot
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}
