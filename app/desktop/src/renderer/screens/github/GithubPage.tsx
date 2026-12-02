// Settings › Workspace › GitHub (#/settings/hub/github): the workspace's GitHub App, a page of its own in the admins'
// group (AdminGithub.tsx: create it, install it on repositories, Test, Remove; on a fleetd cloud team, fleetd's App,
// installed from here). The setup guide's GitHub step embeds the same control. GitHub's trip from the web app comes
// back here (start/kept.ts setupGithubReturn), and so does one that comes back to the old Setup page's address.
import { PageHead } from "../settings/parts";
import { AdminGithub } from "./AdminGithub";
import s from "../settings/settings.module.css";

export function GithubPage() {
  return (
    <div className={s.scroll} data-screen="settings.hub.github">
      <div className={s.column}>
        <PageHead title="GitHub" />
        <AdminGithub />
      </div>
    </div>
  );
}
