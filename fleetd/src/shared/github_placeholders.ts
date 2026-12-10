// What an order's agents hold as `GH_TOKEN` when the workspace has no working GitHub token for them: values GitHub
// refuses, so `gh` and `git push` fail rather than fall back to the machine's own login. The hub hands them over
// (hub/github_app/sessions.ts); an agent's `git` and `gh` recognise them (node/order_token.ts).

/** What an order's agents hold as `GH_TOKEN` once their person's token is taken back: GitHub refuses it. */
export const BLOCKED_TOKEN = "fleetd-github-not-connected-connect-it-in-settings";
/** What an order's agents hold as `GH_TOKEN` once theirs ended before the hub could renew it. */
export const UNRENEWED_TOKEN = "fleetd-github-token-not-renewed-ask-your-lead";
