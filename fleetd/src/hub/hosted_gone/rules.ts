// Reserved hosted-sandbox machine id constants, kept free of hub imports so the CLI can read them cheaply.
import { RUNNER_ID } from "../../shared/sandbox.ts";

/** The machine id of the hub's hosted sandboxes, kept from any computer. */
export const HOSTED_ID = RUNNER_ID;

/** Why nothing joins as HOSTED_ID, or acts on it as a computer: `what` ends the sentence. */
export const hostedIdRefused = (what: string) => `"${HOSTED_ID}" was the workspace's hosted sandboxes, which fleetd no longer runs: ${what}`;
