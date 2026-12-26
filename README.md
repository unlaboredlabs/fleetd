# fleetd

[fleetd](https://fleetd.sh/) is an open-source software factory for Claude Code, OpenAI Codex and Google Antigravity.
Tell one lead what you want to change. It coordinates coding agents in parallel on your machines or in the cloud.
Each writer works on its own branch and opens a pull request for review.

Merge it yourself or let the [merge train](https://fleetd.sh/docs/merge-train) test approved changes together and
merge them when the checks pass.

<!-- The lead clip's poster; the clips themselves play on https://fleetd.sh (site/README.md). -->
[![The fleetd app on a busy storefront: you asked to save carts across the web and the iPhone app, the lead split it into three parts, each with its own writer, and #231 is up with a reviewer on it; the panel lists ten agents at work on four orders](site/showcase-lead-light.jpg)](https://fleetd.sh)

To self-host on macOS or Linux, run this in a terminal.

```sh
curl -fsSL https://fleetd.sh | sh
```

The installer starts `fleetd init`. Connect a model with your own subscription or API key and connect GitHub for pull requests.

[Install](https://fleetd.sh/docs/install) · [Quick start](https://fleetd.sh/docs/quick-start) · [Docs](https://fleetd.sh/docs) · [Contributing](docs/CONTRIBUTING.md)

License: [MIT](LICENSE), except the [`engine/`](engine/) folder, which is under the [Functional Source License](engine/LICENSE)
(FSL-1.1-MIT) and becomes MIT two years after each version.
