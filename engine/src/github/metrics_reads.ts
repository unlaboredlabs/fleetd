// GitHub for the workspace's numbers (src/status/metrics/hosts.ts): fleetd's own reader of a repo (fleetd/hub/metrics/github
// `GitHubSource`) asks through a `gh`, whose `gh api` calls are answered here over HTTP as the team's App.
import type { GhRunner } from "fleetd/hub/metrics/github";
import type { Auth, Github } from "./client.ts";

/**
 * `gh api` as GitHubSource calls it, answered over HTTP: `api graphql -f query=… -f <name>=<value>…` by GraphQL, and
 * `api <path>` by a REST GET. A refusal is thrown with GitHub's words, which the source keeps as the repo's error.
 */
export function httpGh({ github, auth }: { github: Github; auth: Auth }): GhRunner {
  return {
    async run(args) {
      if (args[0] !== "api" || args[1] === undefined) throw new Error(`gh ${args[0] ?? ""} is not a GitHub read`);
      if (args[1] !== "graphql") {
        const body = await github.rest("GET", `/${args[1]}`, { auth });
        return { exitCode: 0, stdout: JSON.stringify(body), stderr: "" };
      }
      let query = "";
      const variables: Record<string, string | number> = {};
      for (let i = 2; i < args.length; i += 2) {
        const field = args[i + 1];
        // -f is a string; -F a typed field, of which GitHubReviews sends integers (`gh`'s own rule for numbers).
        if ((args[i] !== "-f" && args[i] !== "-F") || field === undefined) throw new Error("gh api graphql takes -f name=value or -F name=number");
        const eq = field.indexOf("=");
        const [name, value] = [field.slice(0, eq), field.slice(eq + 1)];
        if (name === "query") query = value;
        else variables[name] = args[i] === "-F" && /^-?\d+$/.test(value) ? Number(value) : value;
      }
      const data = await github.graphql(query, variables, auth);
      return { exitCode: 0, stdout: JSON.stringify({ data }), stderr: "" };
    },
  };
}
