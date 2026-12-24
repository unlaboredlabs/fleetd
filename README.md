# fleetd

<!-- The lead clip's poster; the clips themselves play on https://fleetd.sh (site/README.md). -->
[![The fleetd app on a busy storefront: you asked to save carts across the web and the iPhone app, the lead split it into three parts, each with its own writer, and #231 is up with a reviewer on it; the panel lists ten agents at work on four orders](site/showcase-lead-light.jpg)](https://fleetd.sh)

fleetd is an open-source software factory. Tell one lead agent what you want. It runs Claude Code, Codex and
Antigravity agents in parallel on your machines or in the cloud. Each change gets a pull request, a review and
tests. Merge it yourself or let fleetd merge it when the checks pass.

```sh
curl -fsSL https://fleetd.sh | sh
```

**You need:** macOS or Linux (x64 or arm64), `git`, and the `claude` CLI where agents run. Claude runs on the workspace's API key, your
subscription or each machine's login; GitHub through the workspace's own GitHub App, or `gh`. `fleetd init` walks you
through them, the same steps as the app's first run. About a minute later the workspace runs on this machine, the app is
paired, and you send the lead your first message.

Docs: [fleetd.sh/docs](https://fleetd.sh/docs)<br>
Contributing: [docs/CONTRIBUTING.md](docs/CONTRIBUTING.md)<br>
License: MIT
