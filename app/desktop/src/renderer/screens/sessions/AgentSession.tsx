// One agent's browser, in its own view (agents/AgentWork): under what it is doing now (which says why, when it asks you
// to take over), the session it has open, if any, and the site it is on (or the device it shows), with Watch; asking, Take over, which opens the
// session with the page yours.
import { Hand } from "lucide-react";
import { Button, StateGlyph, Text } from "../../ui";
import { navigate } from "../shell/navigation";
import { panelRoute, type ProjectKey } from "../shell/routes";
import { glyphOf, isLive, placeOf, STATE_WORD } from "./model";
import { useSessions } from "./hub";
import { setControl } from "./live";
import { useDataLayer } from "../../src/data/react";
import s from "./sessions.module.css";

export function AgentSession({ project, laneId }: { project: ProjectKey; laneId: string }) {
  const layer = useDataLayer();
  const session = useSessions(project).find((x) => x.agent.laneId === laneId && isLive(x));
  if (session === undefined) return null;
  const open = () => navigate(panelRoute(project, { tab: "sessions", session: session.id }));
  const asking = session.state === "asking";
  const place = placeOf(session);
  return (
    <div className={s.agentSession} data-state={session.state}>
      <StateGlyph state={glyphOf(session.state)} label={STATE_WORD[session.state]} size="sm" />
      <span className={s.agentSessionWords}>
        <Text size="xs" tone="quiet">
          {place.words}
        </Text>
        {place.site === undefined ? null : <span className={s.site}>{place.site}</span>}
      </span>
      {asking ? (
        <Button
          variant="primary"
          size="sm"
          icon={<Hand aria-hidden />}
          onClick={() => {
            void setControl(layer, session.id, "human");
            open();
          }}
        >
          Take over
        </Button>
      ) : (
        <Button variant="secondary" size="sm" onClick={open}>
          Watch
        </Button>
      )}
    </div>
  );
}
