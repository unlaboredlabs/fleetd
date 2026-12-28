// The vault, secrets and Claude accounts (the hub's hub/vault, onepassword, claude_accounts).
// What is here: each team's own keys (./team_keys.ts), which the other areas seal through, a person's
// items (./tools.ts: vault_* but the imports), the variables' way to the nodes (./deliver.ts), the sweep and the
// follower that keep them in step (./loops.ts), a browser session's fills (./fills.ts), which Claude account each agent runs on (./claude_accounts.ts,
// ./claude_tools.ts), the team's Gemini and OpenAI keys (./gemini_tools.ts, ./openai_tools.ts), and each person's 1Password token (./onepassword.ts, ./onepassword_tools.ts).
import { type Area, type NodeHandler, perInstance } from "../area.ts";
import { rewrapOthers } from "../plugs/sign_in.ts";
import { look } from "./account_look.ts";
import { ACCOUNT_SLOTS } from "./account_slots.ts";
import { LOOK_JOB } from "./account_stop.ts";
import { chatSeam } from "./chat.ts";
import { RENEW_JOB, renewJob } from "./chatgpt_renew.ts";
import { FORGET_JOB, forgetJob, TURN_PAYERS } from "./claude_accounts.ts";
import { tools as claudeTools } from "./claude_tools.ts";
import { DELIVER_JOB, deliver } from "./deliver.ts";
import { tools as geminiTools } from "./gemini_tools.ts";
import { tools as modelTools } from "./model_tools.ts";
import { tools as openaiTools } from "./openai_tools.ts";
import { GROK_RENEW_JOB } from "./kept_signins.ts";
import { FOLLOW_JOB, follow, sweep, wake } from "./loops.ts";
import { FORGET_JOB as MODEL_FORGET_JOB, forgetJob as forgetModel } from "./model_accounts.ts";
import { FORGET_JOB as TOKEN_FORGET_JOB, forgetJob as forgetToken } from "./onepassword.ts";
import { renewGrok } from "./secret_spread.ts";
import { tools as onePasswordTools } from "./onepassword_tools.ts";
import { SWEEP_JOB } from "./store.ts";
import { opensKeptKeys, rewrapAllTeams } from "./team_keys.ts";
import { tools } from "./tools.ts";
import { each, everyBot } from "../seeing.ts";

/** How often an instance that was given the master key before (MASTER_KEY_OLD_FILE) looks for team keys still under it. */
export const REWRAP_EVERY_MS = 10 * 60_000;

const rewrap = perInstance(() => ({ nextMs: 0, running: false }));

/** A node's answer to a delivery belongs to the pass that asked (the link hands it back, on whichever instance). */
const answered: NodeHandler = () => {};

export const area: Area = {
  name: "vault",
  abilities: [TURN_PAYERS, ACCOUNT_SLOTS],
  check: (service) => opensKeptKeys(service),
  tools: { ...tools, ...claudeTools, ...geminiTools, ...openaiTools, ...modelTools, ...onePasswordTools },
  jobs: each(everyBot("a login or an account is the workspace's, and goes to and from every computer that uses it"), { [DELIVER_JOB]: deliver, [SWEEP_JOB]: sweep, [FOLLOW_JOB]: follow, [FORGET_JOB]: forgetJob, [TOKEN_FORGET_JOB]: forgetToken, [MODEL_FORGET_JOB]: forgetModel, [RENEW_JOB]: renewJob, [GROK_RENEW_JOB]: renewGrok, [LOOK_JOB]: look }),
  node: each(everyBot("a computer's answer is handed to the call that waits for it"), { secret_result: answered }),
  sends: ["secret_deliver"],
  // `claude_accounts`: the hub's hand-on of the team's Claude accounts, Gemini key and 1Password tokens to a machine
  // that joins later (its claude_accounts/spread.ts): here ./claude_runner.ts and ./secret_spread.ts, run as each
  // machine links (src/link/socket.ts) and after each save; and its renewal of each ChatGPT sign-in at each sweep
  // (its model_accounts/renew.ts): here ./chatgpt_renew.ts, a job of the team's.
  loops: ["vault", "claude_accounts"],
  events: wake,
  start: chatSeam,
  /**
   * A master key rotation (./README.md): at its start and every ten minutes after, each instance
   * wraps again what is still under the key before. Two instances at it at once each wait for the other's rows and
   * find them done.
   */
  async beat(service) {
    if (!service.config.masterKeyOld) return;
    const state = rewrap(service);
    const now = service.clock.now();
    if (state.running || now < state.nextMs) return;
    state.running = true;
    state.nextMs = now + REWRAP_EVERY_MS;
    try {
      const { rewrapped, left } = await rewrapAllTeams(service);
      console.log(`vault: master key rotation: ${rewrapped} team keys wrapped again by the new master key, ${left} left under a key this instance wasn't given`);
      await rewrapOthers(service);
    } finally {
      state.running = false;
    }
  },
};
