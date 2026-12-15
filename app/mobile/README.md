# app/mobile

The fleetd phone app: Expo and React Native, iOS and Android. What it does for its users, and how to build it on
GitHub, is in [docs/site/src/content/docs/mobile.md](../../docs/site/src/content/docs/mobile.md).

In this directory, with Node 24: `npm ci`, then `npm run typecheck` and `npm test` (vitest), which CI's `mobile`
job runs. The phone's JavaScript engine (Hermes) lacks some newer built-ins, such as
`Array.prototype.toSorted`: check a new one before using it (`src/hermes.test.ts`). After adding or moving a dependency,
`npm run notices` writes the open-source notices Settings shows (`src/notices.json`).

After changing the desktop bot artwork, regenerate the iOS share sheet's copy from this directory:

```sh
bun -e 'import { botLookSwift } from "./plugins/share-extension/botLookSwift"; process.stdout.write(botLookSwift())' > plugins/share-extension/BotLook.swift
```

## On a simulator

Phone changes are judged in a real iOS simulator, on the agents' Mac (`mac --help`). Build the app there, as the
Nightly workflow's `mobile (ios)` job (mac.yml) does:

```sh
mac sim start          # all in use: try again in a minute
mac push
mac run -- 'cd app/mobile && npm ci --no-audit --no-fund && npx expo prebuild --platform ios --clean &&
  xcodebuild -workspace ios/fleetd.xcworkspace -scheme fleetd -configuration Release -sdk iphonesimulator \
    -destination "generic/platform=iOS Simulator" CODE_SIGN_IDENTITY=- DEVELOPMENT_TEAM= build | tail -n 30'
agent-device install ../DerivedData/Build/Products/Release-iphonesimulator/fleetd.app
```

`mac sim end` when done, so the next agent gets the simulator.

## A hub to pair with

For a hub with real-looking data, never the live hub:

```sh
scripts/phone-lab.sh up      # from the repo root, on the devbox
```

It starts a throwaway hub and node of their own under `$TMPDIR/phone-lab` (their own `FLEETD_HOME` and `HOME`, no
service, the factory lab's offline fleet), the hub on the devbox's tailnet address so the Mac reaches it. It seeds
four projects (two with a picture), chats with the person's messages and the lead's replies, and an order waiting on
an approval in inventory's chat. No real claude runs: the leads are the lab's claude stand-in, which answers a new
message `lab-ok`.

It prints a pairing code, the hub address, and the line that opens the pairing link in your simulator, with the app
installed:

```sh
mac run -- 'xcrun simctl --set "$FLEETD_MAC_SIM_SET" openurl "$FLEETD_MAC_SIM" "fleetd://pair?hub=…&code=…"'
```

The app asks to pair with that hub; once it has, the chats list shows the four projects. A code works once, for 15
minutes: `scripts/phone-lab.sh pair` prints a new one. `scripts/phone-lab.sh down` stops only what `up` started and
deletes its folder.

To try a phone screen (an iPhone Duo or an iPhone in its device, its controls, a replay), `scripts/phone-lab.sh mac`
adds a stand-in for the agents' Mac to the lab hub (`fleetd/scripts/screen-lab.ts`): **New Screen › iPhone** then
opens one, its pictures real simulator screenshots that follow its rotation, posture and controls. Give it a folder of
your own (`scripts/phone-lab.sh mac <dir>` with `closed.jpg`, `half-open.jpg`, `open.jpg`, `laptop.jpg`, `iphone.jpg`,
`iphone-left.jpg`) to change them. The lab hub runs this checkout's fleetd: set `FLEETD_BIN=fleetd/dist/fleetd` after
`bun run compile` in `fleetd/` when a change reaches the hub.

To try the Phone sheet (a chat's **Info › Phone**), `scripts/phone-lab.sh iphone` starts that Mac with a stand-in for a
real iPhone plugged into it and turns its switch on: the next **New Screen › iPhone** stands for an agent's lend of it.
