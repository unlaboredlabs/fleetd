// The names chat's approvals need of a lead's proposal, in a file that imports nothing: chat's requests import it
// while the projects area imports chat, so neither waits on the other to load.

/** The tool a lead's proposal comes as, in its session's prompt (approvals/index.ts `PROJECT_PROPOSE_TOOL`). */
export const PROJECT_PROPOSE_TOOL = "mcp__fleetd__project_propose";
/** A person approved a proposal's card (chat's `approval_answer` queues it): make the project, then answer the prompt. */
export const PROPOSAL_JOB = "projects.proposal";
