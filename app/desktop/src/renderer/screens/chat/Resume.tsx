// Resume: lifts a machine's usage pause now (usage_resume), wherever the pause shows: the chat's blocked line, and in
// Settings › Providers › Anthropic, People and the machine's page (admin/PauseNotice.tsx). Every
// agent parked there is sent "continue"; one whose login is still limited parks again with the real reset. The hub decides who may (operate on the machine); a refusal shows in its own words.

import { useState } from "react";
import { Button, toast } from "../../ui";
import { useData, useDataLayer } from "../../src/data/react";
import { RUNNER_ID } from "../../../shared/providers";
import { resumedWords, STILL_LIMITED } from "../../../shared/usageResume";

export function ResumeButton({ machineId }: { machineId: string }) {
  const layer = useDataLayer();
  const name = useData((d) => d.machines[machineId]?.name ?? (machineId === RUNNER_ID ? "fleetd's computers" : machineId));
  const [busy, setBusy] = useState(false);
  const resume = async () => {
    setBusy(true);
    const out = await layer.call("usage_resume", { machineId });
    setBusy(false);
    if (!out.ok) {
      toast({ title: `Couldn't resume ${name}`, description: out.error.fix ?? out.error.message, tone: "danger" });
      return;
    }
    toast({
      title: `Resumed ${name}`,
      description: `${resumedWords(out.output.resumed)} ${STILL_LIMITED}`,
      tone: "success",
      key: `usage-resume-${machineId}`,
    });
  };
  return (
    <Button variant="link" disabled={busy} onClick={() => void resume()} aria-label={`Resume ${name}: end its pause for usage limits now`}>
      {busy ? "Resuming…" : "Resume"}
    </Button>
  );
}
