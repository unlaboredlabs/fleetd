// GitHub's webhook for fleetd's one App: `POST https://accounts.<base>/github/webhook`, the App's Webhook URL. A
// self-hosted hub reads GitHub by polling and has no webhook.
//
// The body is signed with the App's webhook secret (`x-hub-signature-256`), checked in constant time before anything
// in it is read. An installation is every team's that bound it (`github_install_teams`, of no team, the one thing
// read here before a team is known); each team's change is a transaction of that team's:
// - `installation` deleted: unbound from every team, and what it handed out cut off (./handed.ts): revoked at GitHub
//   (dead there already), taken out of the leads' computers at their next beat, and the orders' agents' tokens on
//   repositories it reached taken back by the revoke job's sweep (./cutoff.ts).
// - `installation` suspend / unsuspend: suspended, the team gets no token for it and it reaches nothing, until GitHub
//   says it is back, when it is read again at once; what it handed out is cut off as at a delete.
// - `installation_repositories` removed: read again at its next use, and what it handed out cut off as at a delete:
//   each computer and agent it still reaches gets a new token from that read.
// - `installation_repositories` added: read again at once, as a chat may wait for one of them (src/leads/connects.ts).
// - `installation_target`, `installation` new_permissions_accepted: read again at its next use.
// - `issues` labeled `fleetd` and closed (the issues rules' `fromWebhook`): queued in each team that bound the
//   installation and has a bot watching the repo, a labelling only to the one where the labeller's GitHub account (the
//   sender's id) is connected to one of the team's people (./issue_rows.ts `deliver`), which ./issues.ts decides.
// - `pull_request`, `pull_request_review`, `pull_request_review_thread`, `check_suite` and `status` on a
//   repository: each team that bound the installation and has a train on that repository is awake (src/awake.ts
//   `fleetd_awake()`, in the team's transaction), so an idle team's train polls, which wait while it is idle
//   (src/jobs.ts `WAIT_WHILE_IDLE`), are due at once and read what changed: a person's review or merge on GitHub, a
//   thread resolved (which releases a Change the people pass holds, src/train/people.ts), a label, a check that ended.
//   What it says changed is kept too (./told.ts `told`): the train reads a PR or a list again once it was told of it,
//   not every few seconds, so many agents at once don't use up the installation's rate limit.
//   A `pull_request` `converted_to_draft` also puts the PR's Change waiting in line back to "draft, waiting to be
//   marked ready" at once (src/train/changes.ts `draftedOnGitHub`); the step reads every PR again right before it
//   batches or merges it, so a delivery that never came lands no draft either.
// Any other event is answered and left alone.
import { createHmac, timingSafeEqual } from "node:crypto";
import type { Change } from "fleetd/contracts";
import { TRAIN_CONTEXT } from "fleetd/hub/train/text";
import { fromWebhook } from "fleetd/hub/issues/rules";
import type { Asked, Service } from "../area.ts";
import { type Deps, NOT_SET_UP, stale, suspend, testApp, unbind } from "./app.ts";
import { cut } from "./handed.ts";
import { deliver } from "./issue_rows.ts";
import { LAG_MS, type Told, told } from "./told.ts";
import { lock } from "../train/locks.ts";
import { failedChecks } from "../train/merge.ts";
import { schedulePass } from "../train/reviews.ts";
import { draftedOnGitHub } from "../train/changes.ts";
import { body as bodyOf } from "../web/request.ts";

/** The events that may change what a repository's train waits on: each wakes the teams with a train there. */
const TRAIN_EVENTS = new Set(["pull_request", "pull_request_review", "pull_request_review_thread", "check_suite", "status"]);

/** The most of a delivery read: an installation's events are small, and a larger body isn't read whole. */
const BODY_MAX_BYTES = 1024 * 1024;

const answer = (status: number, message: string) => Response.json({ message }, { status });

/** Whether `signature` (`sha256=<hex>`) is the body's HMAC under `secret`. */
export function signed(secret: string, body: Uint8Array, signature: string | null): boolean {
  if (signature === null || !signature.startsWith("sha256=")) return false;
  const want = createHmac("sha256", secret).update(body).digest();
  const got = Buffer.from(signature.slice("sha256=".length), "hex");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** The teams that bound `installation`. */
async function teamsOf(service: Service, installation: number): Promise<string[]> {
  const rows = await service.db.sql<{ team_id: string }[]>`select team_id from github_install_teams where installation_id = ${installation}`;
  return rows.map((r) => r.team_id);
}

/** The PR a `pull_request` `converted_to_draft` delivery names: its number and head; undefined when it names none. */
function draftedPull(payload: unknown): { number: number; head: string } | undefined {
  const pull = (payload as { pull_request?: { number?: unknown; draft?: unknown; head?: { sha?: unknown } } }).pull_request;
  const number = pull?.number;
  const head = pull?.head?.sha;
  if (pull?.draft !== true || typeof number !== "number" || !Number.isSafeInteger(number) || typeof head !== "string" || !/^[0-9a-f]{40}$/i.test(head)) return undefined;
  return { number, head };
}

/** What a delivery on a repository says changed: the PR it names, and the lists an action moves one on or off. */
function toldOf(event: string, payload: unknown): Told {
  const { action, pull_request: pull } = payload as { action?: unknown; pull_request?: { number?: unknown; merged?: unknown } };
  if (typeof pull?.number !== "number" || !Number.isSafeInteger(pull.number)) return {};
  if (event !== "pull_request") return { pull: pull.number };
  return { pull: pull.number, lists: action !== "closed" ? ["open"] : pull.merged === true ? ["merged", "open"] : ["open"] };
}

/** A completed check, or release of a hold that may have outlasted it. Only the head is a hint, never the verdict. */
function recheckHead(event: string, payload: unknown): string | undefined {
  const { action, check_suite, context, sha, label, pull_request } = payload as {
    action?: unknown; check_suite?: { head_sha?: unknown }; context?: unknown; sha?: unknown;
    label?: { name?: unknown }; pull_request?: { head?: { sha?: unknown } };
  };
  const released = action === "ready_for_review" || (action === "unlabeled" && typeof label?.name === "string" && label.name.toLowerCase() === "hold");
  const head = event === "check_suite" && action === "completed" ? check_suite?.head_sha
    : event === "status" && context !== TRAIN_CONTEXT ? sha
    : event === "pull_request" && released ? pull_request?.head?.sha : undefined;
  return typeof head === "string" && /^[0-9a-f]{40}$/i.test(head) ? head.toLowerCase() : undefined;
}

/** `POST /github/webhook` on the accounts host. */
export async function webhookRoute(deps: Deps, asked: Asked, service: Service): Promise<Response> {
  if (asked.request.method !== "POST") return answer(404, "Nothing is here.");
  if (!deps.app) return answer(503, `${NOT_SET_UP}.`);
  const body = await bodyOf(asked.request, BODY_MAX_BYTES);
  if (!body) return answer(413, "This delivery is too large.");
  if (!signed(deps.app.webhookSecret, body, asked.request.headers.get("x-hub-signature-256"))) return answer(401, "The signature doesn't match.");
  let payload: { action?: unknown; installation?: { id?: unknown } };
  try {
    payload = JSON.parse(Buffer.from(body).toString("utf8")) as typeof payload;
  } catch {
    return answer(400, "This delivery isn't JSON.");
  }
  const event = asked.request.headers.get("x-github-event") ?? "";
  const id = payload.installation?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id)) return new Response(null, { status: 204 });
  if (event === "issues") {
    const issue = fromWebhook(event, payload);
    const sender = (payload as { sender?: { id?: unknown } }).sender?.id;
    if (issue) await deliver(service, await teamsOf(service, id), issue, typeof sender === "number" && Number.isSafeInteger(sender) ? sender : undefined);
    return new Response(null, { status: 204 });
  }
  if (TRAIN_EVENTS.has(event)) {
    const repo = (payload as { repository?: { full_name?: unknown } }).repository?.full_name;
    if (typeof repo !== "string") return new Response(null, { status: 204 });
    const drafted = event === "pull_request" && payload.action === "converted_to_draft" ? draftedPull(payload) : undefined;
    const changes = toldOf(event, payload);
    const head = recheckHead(event, payload);
    for (const team of await teamsOf(service, id)) {
      await service.db.transaction(team, async (tx) => {
        // Match inside the existing train lookup. Unrelated deliveries add no queries or jobs.
        const rows = head
          ? await tx<{ data: Change | null }[]>`select c.data from trains t left join changes c on c.team_id = t.team_id and c.repo = t.repo
              and c.state = 'ci_failed' and c.data ->> 'headSha' = ${head} where t.repo = ${repo.toLowerCase()} order by c.n`
          : await tx<{ data: null }[]>`select null as data from trains where repo = ${repo.toLowerCase()}`;
        if (!rows.length) return;
        for (const { data } of rows) {
          if (!data || !failedChecks(data)) continue;
          // A pass already writing its result must finish scheduling before we replace its next pass.
          await lock(tx, `gate:${data.changeId}`);
          await schedulePass(tx, data, service.clock.now(), LAG_MS / 1000, 0, head);
        }
        await tx`select fleetd_awake()`;
        await told(tx, repo, service.clock.now(), changes);
        if (drafted) await draftedOnGitHub(tx, service.clock, repo.toLowerCase(), drafted.number, drafted.head);
      });
    }
    return new Response(null, { status: 204 });
  }
  const action = typeof payload.action === "string" ? payload.action : "";
  const change =
    event === "installation" && action === "deleted"
      ? "unbind"
      : event === "installation" && (action === "suspend" || action === "unsuspend")
        ? action
        : event === "installation_repositories" && action === "removed"
          ? "cut"
          : event === "installation_repositories" || event === "installation_target" || (event === "installation" && action === "new_permissions_accepted")
            ? "stale"
            : undefined;
  if (change === undefined) return new Response(null, { status: 204 });
  const now = service.clock.now();
  for (const team of await teamsOf(service, id)) {
    await service.db.transaction(team, async (tx) => {
      if (change === "unbind") await unbind(tx, now, id);
      else if (change === "stale") await stale(tx, id);
      else if (change === "cut") {
        // Repositories taken off it: what it handed out reached them, so it is cut off, and handed again from a
        // fresh read where it still reaches.
        await stale(tx, id);
        await cut(tx, now, id);
      } else await suspend(tx, now, id, change === "suspend");
    });
    // GitHub is asked now, even while an older read is under way or right after one failed. If it doesn't answer, the
    // installation is read at its next use.
    if (change === "unsuspend" || (event === "installation_repositories" && action === "added")) await testApp(deps, service, team).catch(() => undefined);
  }
  return new Response(null, { status: 204 });
}
