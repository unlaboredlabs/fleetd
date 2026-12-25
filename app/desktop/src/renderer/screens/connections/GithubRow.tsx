// GitHub in the Connections window: where the workspace's GitHub App is installed, or that it isn't yet, and its page,
// which is Settings' own (github/AdminGithub.tsx). On Settings' page that part stands above the list instead.
import type { GithubApp } from "../../../shared/contracts";
import { useHub, useToolQuery } from "../../src/data/react";
import { useServes } from "../admin/role";
import { AdminGithub } from "../github/AdminGithub";
import { adminNames, adminWho } from "../sessions/pickScreen";
import { listWords } from "../github/words";
import { GithubLogo } from "./marks";
import { Row } from "./rows";
import c from "./connections.module.css";

const noInput = {};

export interface Github {
  /** Not read yet. */
  readonly pending: boolean;
  /** Not connected, and this person may connect it. */
  readonly offers: boolean;
  /** Whose repositories it reaches, or how the workspace reaches GitHub without it. */
  readonly account: string;
  readonly connected: boolean;
  /** Why it doesn't work, as its last read said. */
  readonly trouble: string | undefined;
  /** Who a member asks. */
  readonly who: string;
}

/** What GitHub is to this workspace; null where it has none to connect, or can't say. */
export function useGithub(on: boolean, admin: boolean): Github | null {
  const cloud = useHub().cloud === true;
  const creates = useServes("github_app_create") && !cloud;
  const read = useToolQuery("github_app_get", noInput, { enabled: on });
  const people = useToolQuery("people_list", noInput, { enabled: on && !admin });
  if (!on || read.isError || (read.data !== undefined && read.data.app === undefined && !creates)) return null;
  const app: GithubApp | undefined = read.data?.app;
  const accounts = (app?.installations ?? []).map((i) => i.account);
  const connected = accounts.length > 0;
  return {
    pending: read.data === undefined || (!admin && people.isPending),
    offers: admin && !connected,
    account: connected ? listWords(accounts) : "Not connected",
    connected,
    trouble: connected && app?.lastTest?.ok === false ? app.lastTest.said : undefined,
    who: adminWho(adminNames(people.data?.people ?? [])),
  };
}

export function GithubRow({ github, onOpen }: { github: Github; onOpen: (() => void) | undefined }) {
  const asks = !github.connected && !github.offers && !github.pending;
  // On a line of its own, whole at a phone's width too.
  const said = asks ? `Not connected: ask ${github.who}.` : github.trouble;
  return (
    <Row
      id="github"
      mark={<GithubLogo />}
      name="GitHub"
      account={asks ? undefined : github.account}
      trouble={said === undefined ? null : { text: said, tone: "warning" }}
      fix={github.offers && onOpen !== undefined ? { label: "Connect", onClick: onOpen } : null}
      onOpen={onOpen}
      data={{ "data-github": github.connected ? "connected" : "off" }}
    />
  );
}

/** Settings' GitHub, in the window: Connect GitHub, or where it is installed and how to change that. */
export function GithubPage() {
  return (
    <div className={c.body}>
      <AdminGithub />
    </div>
  );
}
