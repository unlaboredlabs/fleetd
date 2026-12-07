// A bot's browser sign-ins (its Projects page): every browser session of the bot, its lead's, its agents' and a
// person's screen of it, on any computer, starts signed in to the sites it signed into before. The workspace keeps
// them, sealed, for this bot alone. Forget browser sign-ins is project_signins_forget: the workspace drops them at once,
// with no machine online; a session open now keeps its browser but saves nothing back. Deleting the bot deletes them
// too. It is offered unless the workspace says the bot has none (project_settings_get's signinsKept). Its skills
// (Skills) are in its panel; the page links there.
import { useState } from "react";
import { Button, Dialog, Text } from "../../ui";
import { errorText, useHubCall, useLive } from "./hub";
import { navigate } from "../shell/navigation";
import { projectSkills } from "../shell/routes";
import { revealNext } from "./search";
import { DangerButton, SettingsRow } from "./parts";
import { PROJECT_TOOLS } from "../projects/model";

type Ref = { machineId: string; projectId: string };

export function SigninsSetting({ projectRef, kept }: { projectRef: Ref; kept: boolean | undefined }) {
  const live = useLive();
  const [asking, setAsking] = useState(false);
  const [done, setDone] = useState(false);
  return (
    <SettingsRow
      reveal="projects.signins"
      title="Browser sign-ins"
      hint="Its browser sessions start signed in to the sites it signed into before, on every computer. The workspace stores them encrypted, for this bot alone."
      line={done ? <span role="status">Forgotten. Its next browser session starts signed out.</span> : kept === false ? "None kept yet." : null}
      control={
        kept === false || done ? undefined : (
          <DangerButton
            disabled={!live}
            onClick={() => {
              setDone(false);
              setAsking(true);
            }}
          >
            Forget browser sign-ins…
          </DangerButton>
        )
      }
    >
      {asking ? (
        <ForgetDialog
          projectRef={projectRef}
          onClose={(forgotten) => {
            setAsking(false);
            setDone(forgotten);
          }}
        />
      ) : null}
    </SettingsRow>
  );
}

function ForgetDialog(props: { projectRef: Ref; onClose: (forgotten: boolean) => void }) {
  const hubCall = useHubCall();
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const go = () => {
    setBusy(true);
    setProblem(null);
    hubCall(PROJECT_TOOLS.signinsForget, props.projectRef).then(
      () => {
        setBusy(false);
        props.onClose(true);
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(errorText(e));
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => !o && !busy && props.onClose(false)}
      title="Forget browser sign-ins?"
      description="Its next browser session, on any computer, starts signed out of every site. Its chat, memory, folder, vault logins and allowed sites stay."
      footer={
        <>
          <Button onClick={() => props.onClose(false)} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" disabled={busy} onClick={go}>
            {busy ? "Forgetting…" : "Forget browser sign-ins"}
          </Button>
        </>
      }
    >
      {problem === null ? null : (
        <div role="alert">
          <Text tone="danger">{problem}</Text>
        </div>
      )}
    </Dialog>
  );
}

/** What the lead has learned to do: its skills are listed in Agents' Skills, each one's history in the panel. */
export function SkillsSetting({ projectRef }: { projectRef: Ref }) {
  return (
    <SettingsRow
      reveal="projects.skills"
      title="Skills"
      hint="What this bot's lead has learned to do. It saves and improves its own skills as it works; you see every change, edit, undo or turn one off."
      control={
        <Button
          variant="secondary"
          onClick={() => {
            revealNext("agents.skills");
            navigate(projectSkills(projectRef));
          }}
        >
          Open its skills
        </Button>
      }
    />
  );
}
