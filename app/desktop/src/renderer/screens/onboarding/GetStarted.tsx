import { Bot, Button, EmptyState } from "../../ui";
import { useEveryone } from "../admin/role";
import { TAGLINE } from "./setup";
import s from "./onboarding.module.css";

/** `#/` with no projects yet: the next step's button, where the welcome left it, as every empty state, the bot its mark. */
export function GetStarted({ onAddProject }: { onAddProject: () => void }) {
  const everyone = useEveryone();
  return (
    <div className={s.empty}>
      <EmptyState
        title={everyone === undefined ? "Add a bot to get started" : "Add your team's first bot"}
        mark={<Bot state="idle" size={48} />}
        actions={
          <Button variant="primary" onClick={onAddProject}>
            Add a bot
          </Button>
        }
      >
        {everyone === undefined ? TAGLINE : `${everyone} can use it.`}
      </EmptyState>
    </div>
  );
}
