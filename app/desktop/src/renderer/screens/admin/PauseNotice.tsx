// A machine's usage pause where Settings shows it (Settings › AI's Claude row, a person's People row, the machine's page),
// with the chat's own Resume beside it: the same usage_resume, the same toast, a refusal in its own words.
import { ResumeButton } from "../chat/Resume";
import { HubText } from "../projects/HubText";
import { Notice } from "../settings/parts";

export function PauseNotice({ machineId, line }: { machineId: string; line: string }) {
  return (
    <Notice tone="warning" action={<ResumeButton machineId={machineId} />}>
      <HubText>{line}</HubText>
    </Notice>
  );
}
