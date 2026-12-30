// run.ts runs each scenario on its own factory.
import { agentMessages } from "./agentMessages.ts";
import { artifactExamples } from "./artifactExamples.ts";
import { leadWake } from "./leadWake.ts";
import { selfHealing } from "./selfHealing.ts";
import { throughput } from "./throughput.ts";

export const SCENARIOS = [
  { name: "throughput", run: throughput },
  { name: "self-healing", run: selfHealing },
  { name: "lead-wake", run: leadWake },
  { name: "agent-messages", run: agentMessages },
  { name: "artifact-examples", run: artifactExamples },
] as const;
