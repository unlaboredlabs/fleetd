---
title: The agents' Mac
description: Lend one Mac to every agent for Xcode builds, iOS simulators and Mac apps.
---

This page is for setting up one Mac that every agent can use for Xcode builds, iOS simulators and Mac apps.

Agents keep running on their own machines and reach the Mac with the `mac` command. No agent runs on the Mac itself,
and it gets none of your bots' secrets. A Mac nobody else uses, such as a Mac mini, works best.

If your agents already run on a Mac, you don't need a second one: see [One Mac](#one-mac).

## One Mac {#one-mac}

A Mac that runs agents lends them its own Xcode and iOS simulators. Its agents use the same `mac` commands, on that
same Mac:

- `mac run` runs in the agent's own working copy of the repo. `mac push` has nothing to copy, and `mac pull` copies
  within that working copy.
- `mac sim start` gives the agent one of that Mac's own simulators, from the ones it keeps ready. agent-device drives it,
  and it shows under **Screens** like any agent's simulator.
- `mac run`, `mac push` and `mac sim start` print one line saying which Mac they used.

Nothing to set up beyond Xcode (the [Xcode block](#xcode) once, and an iOS runtime). The first `mac sim start` makes
the clean simulator the Mac copies the others from, once: it takes a few minutes, and `mac sim start` waits for it. From
then on the Mac keeps up to three simulators started and ready (within **iOS simulators at once**), of the models its
agents start most, so a `mac sim start` takes a second or two ([ready simulators](#sim-pool)). A person can open an iPhone screen on that Mac from the start too. A Mac
without Xcode offers no simulators, and `mac sim start` says Xcode is missing. If Node.js isn't on the Mac, fleetd installs its own copy for agent-device.

At most two simulators run at once, the ready ones and any `--device` model included. Change it on the Mac's page,
under **Screens › iOS simulators at once**; the Mac takes a new number at once.

Which Mac an agent uses:

| The agent runs on | `mac` uses |
|---|---|
| A Mac | That Mac, even when an agents' Mac is joined |
| Any other machine | The agents' Mac, as before |

A Mac lends its simulators only to its own agents, never to agents on other machines. **Agents may use this Mac**
switches the agents' Mac alone.

## Set it up {#setup}

**No display?** Enable [Screen Sharing](https://support.apple.com/guide/mac-help/turn-screen-sharing-on-or-off-mh11848/mac)
once in person, or have your [device manager enable remote control](https://support.apple.com/en-us/102024).
Then sign in with Apple Screen Sharing for the first two grants. If fleetd already has both, skip this step.
SSH alone doesn't create a desktop login. Starting a service with `launchctl` isn't a supported way to grant control;
[Apple says](https://support.apple.com/guide/remote-desktop/enable-remote-management-apd8b1c65bd/mac) `kickstart`
can't enable Screen Sharing on macOS 12.1 or later.

### From the fleetd app {#app}

1. On your main computer, open **Settings › Workspace › Machines**, click **+**, then **A Mac for agents**. It shows a
   6-digit code.
2. On the Mac, open the [fleetd app](/docs/desktop-app) and choose **Set up this Mac for agents…** in the
   **fleetd** menu.
3. Type the code. The app finds your workspace, installs fleetd and joins.
4. Click **Allow** for **Accessibility**, then **Screen Recording**, and turn on **fleetd** in each System Settings
   pane that opens. Then click **Allow** in macOS's screen capture prompt.
5. Follow the remaining checks in the same list. **Enable access** lets developers debug without repeated password
   prompts. Approve only if you want this on the Mac. End any recorded screen before entering a password in Screen Sharing.
   From any computer, **Mac setup** on the machine page shows what’s left. **Open on Mac** brings up the right
   pane in the live view. **Copy SSH command** copies a command to run in your own SSH session as the signed-in user.

The code works once, for 10 minutes.

### In Terminal {#terminal}

Choose **Use Terminal instead** under the code. In Terminal or over SSH as the signed-in user:

1. Run the Xcode block below once, if Xcode is installed.
2. Paste the join line. Approve the prompts in Screen Sharing. If the installer ran without a terminal, run
   `fleetd node grants --ask accessibility` and then `fleetd node grants --ask screen_recording` over SSH.
   The signed-in user's fleetd service requests each grant in their desktop session, not in the SSH terminal.
   If macOS asks about direct capture, run `fleetd node grants --ask screen_capture` and choose **Allow**.

#### Xcode, once {#xcode}

```sh
sudo xcodebuild -license && sudo xcodebuild -runFirstLaunch
sudo DevToolsSecurity -enable
sudo dseditgroup -o edit -a "$(id -un)" -t user _developer
```

Without these, builds and simulators stop at a password prompt nobody is there to answer. Get Xcode from the App
Store, and an iOS runtime with `xcodebuild -downloadPlatform iOS`.

#### The join line {#join}

```sh
curl -fsSL https://fleetd.sh | FLEETD_JOIN_CODE=<code> sh -s -- --join http://devbox.example.ts.net:4790 --machine-id mac --mac --version <workspace version>
```

The code works once, for 15 minutes.

#### CocoaPods {#cocoapods}

`pod install` needs CocoaPods. Once Xcode and its command line tools are ready, fleetd uses an existing Homebrew
installation to install missing CocoaPods. It never uses `sudo` or installs Homebrew itself. If installation fails,
the CocoaPods check shows the command to run:

```sh
/opt/homebrew/bin/brew install cocoapods
```

### Screen lock and sleep {#awake}

fleetd turns off the idle screen saver for this account on this Mac. Choose **Stop being the agents’ Mac**
in the fleetd app on the Mac to restore the previous timer.

This happens when the Mac joins or its node next updates. The display can still turn off. Your password and
FileVault settings stay as they are. **Let bots use this computer** on a personal Mac doesn't change its timer.
Keep the agents' Mac in a secure place because it can stay unlocked while unattended.

A manual lock, a hot corner, sleep or a managed policy can still lock the screen. Under **Settings › Workspace ›
Machines**, open the Mac and look under **Mac setup**. **Screen saver** says if a managed profile overrides
the timer. Expand the ready checks and read **Screen lock** for the cause of a current lock, when macOS reports
it, and how to prevent it. fleetd can't unlock the screen. Physical clicks, keys and screenshots
wait for you to unlock it. Builds, simulators and shell jobs keep running while the Mac is awake. Agents can use
`agent_desktop` to read an app's accessibility tree and act on its controls without moving the pointer.

In **Energy**, turn on **Prevent automatic sleeping when the display is off** to keep the Mac awake if fleetd stops.
After a restart, follow the sign-in notice on the machine page. A locked disk must be unlocked before fleetd can start.

### A user of its own {#own-user}

Agents act as the Mac account fleetd runs in, so they can read what it can. To keep them out of your files, make a
standard user for them and set up from there:

```sh
sudo sysadminctl -addUser agents -fullName "fleetd agents" -password -
sudo dseditgroup -o edit -a agents -t user _developer
chmod 700 ~
```

Then sign in as fleetd agents through Screen Sharing and run setup as that user.

## How agents use it {#use}

| Command | Does |
|---|---|
| `mac push` | Copy the agent's work to its folder on the Mac |
| `mac run -- <command>` | Run a command there (`--bg` to keep it running) |
| `mac pull <path>` | Copy a file or folder back |
| `mac sim start` | Get an iOS simulator of its own |

A typical turn:

```sh
mac push
mac run -- xcodebuild -scheme App -destination 'platform=iOS Simulator,name=iPhone 17' test
mac pull ../DerivedData/Logs/Test out/test-logs
```

A command gets none of the agent's secrets unless it passes one with `--env NAME`.

The Mac's Tailscale is the person's, and how its simulators reach servers on the tailnet. In `mac run`, `tailscale`
(and the app's own `/Applications/Tailscale.app/Contents/MacOS/Tailscale`) only reads it: `status`, `ip`, `version`,
`whois`, `ping` and `netcheck`, and only while it is connected. Run while it was disconnected, the app's command
started Tailscale and then left it stopped. `up`, `down`, `set`, `login`, `logout`, `switch` and the rest are refused.

A job keeps running while an update restarts the workspace and fleetd on the Mac. `mac run` picks up its output
where it stopped once the Mac is back.

Builds take turns. Each `xcodebuild` that builds (`expo run:ios` too) waits until the Mac has room for it: one build per
4 cores, and one per 4 GB of memory past 8 GB, whichever allows fewer (2 at once on a 12-core, 16 GB Mac mini). Each build
gets its share of the cores. A build past them waits and says so in its output, then starts once one ends.

## iOS simulators {#sim}

`mac sim start` gives the agent its own iPhone simulator. The agent drives it with
[agent-device](https://github.com/callstack/agent-device), and `mac sim end` deletes it. An unused simulator ends
after 30 minutes.

- For another model: `mac sim start --device "iPad Pro 13-inch (M5)"`.
- When all simulators are in use, or the Mac is short of disk space, agents wait in line, first come first served.
  `mac sim start` says once what it waits for and who has it, and ends when the simulator is there. A waiting agent
  leaves the line with `mac sim end`. One whose command was cut off keeps its place if it runs the command again within
  two minutes; after about seven it is out of the line. An update of fleetd on the Mac keeps the line.
- The Mac runs at most two simulators at once, the ones kept ready included, or one with less than 11 GB of memory.
  Change it on the Mac's page in **Settings › Workspace › Machines**, under **Screens › iOS simulators at once**. Each
  takes about 3 GB. A `--device` simulator counts from the moment it starts booting, so nobody gets past the limit
  while it boots.
- The limit holds for fleetd's own simulators. Within two minutes, fleetd shuts down and deletes one of its own that no
  agent got from `mac sim start`, such as one a finished agent left behind. The ready one also gives way when the limit is
  lowered. Agents' simulators live in Xcode's default set, named `fleetd-…`, so Xcode lists them too. fleetd never
  touches the other simulators there.
- Other agents' simulators are booted in that same set. In `mac run`, simctl's `booted` is the agent's own simulator
  (`$FLEETD_MAC_SIM`), and refused while it holds none. `xcrun simctl shutdown|erase|delete all` is refused too.
- Instruments profiles the app in the agent's simulator, with any template (Time Profiler, Allocations…):
  `mac run -- 'xcrun xctrace record --template "Time Profiler" --device "$FLEETD_MAC_SIM" --attach <pid> --time-limit 10s --output app.trace'`,
  where `xcrun simctl --set "$FLEETD_MAC_SIM_SET" launch "$FLEETD_MAC_SIM" <bundle id>` prints the pid. Then
  `xcrun xctrace export --input app.trace --toc` reads it. Start Instruments' service in the simulator first, or the
  first attach may say "Cannot find process":
  `xcrun simctl --set "$FLEETD_MAC_SIM_SET" spawn "$FLEETD_MAC_SIM" launchctl start com.apple.instruments.deviceservice`.

### Ready simulators {#sim-pool}

The Mac keeps simulators started and ready, with agent-device already running in each, so `mac sim start` hands one
over in a second or two rather than starting one for half a minute or more.

- It keeps the models agents started lately: each start counts, a start a day old half as much. A model gets a ready
  simulator of its own once it is 15% of the starts; before any start counts, it's the iPhone of the clean simulator.
  With room for 4 and agents mostly starting `--device "iPhone Duo"`, the ready ones are Duos.
- After an agent takes one, the Mac starts another in the background, while there's room for it. One boots at a
  time: a booting simulator keeps several cores busy, and on a 12-core Mac mini one boot takes about 28 s alone but
  about 45 s with two at once. Three ready ones meet a burst of three starts instead, with no boot.
- An agent's request comes before keeping simulators ready. A start that finds none of its model ready takes the one
  booting if it is that model; otherwise ready ones of other models, or the boot under way, give way to one booted for
  it. On the agents' Mac, template boots, named models and `mac run`'s `xcrun simctl boot` share the same turn.
  Ready and booting ones count within **iOS simulators at once**.
- No agent gets a simulator another agent used. `mac sim end` (or 30 idle minutes) shuts the agent's simulator down and
  deletes it with its apps, data, keychain and sign-ins, and the agent-device files that drove it. The next one is a
  fresh clone of a clean, never-lent simulator.
- The first `--device` start of a model makes the Mac a template of it: a clean simulator booted once and shut down,
  about 3 GB on disk. From then on that model boots as a clone of its template, in a few seconds, rather than from
  nothing in half a minute or more.
- To start a spare, the Mac budgets 3 GB per simulator, including those agents hold, and keeps 8 GB for other work.
  On a 16 GB Mac that leaves room for two spares with none held, one with one held, and none with two or more held.
  Agents can still request up to **iOS simulators at once**. While macOS reports it's short of memory, the Mac boots none ahead
  and shuts ready ones down, the least wanted first, never one an agent holds. A `mac sim start` still gets one, booted for
  it. The Mac boots ready ones again once memory frees up.
- Set how many it keeps ready in node.json, `"ios": {"warm": N}`. With 0 it keeps none ready, and each `mac sim start`
  waits for one booted for it. It never keeps more than **iOS simulators at once** allows beside the agents' own.

### Watch or take over a simulator {#sim-screens}

Each simulator shows under **Screens**, named for its device and agent. Watch it live, click **Take over** to tap and
type in it yourself, and **Hand back** when done. See [Screens](/docs/browser-sessions#takeover).

To open a simulator of your own, choose **New screen › iPhone** and pick the model.

A simulator is recorded from its start to its end, watched or not. The recording is the live view itself, frame for
frame: upright as the simulator's screen is, and on an iPhone Duo the panel its fold lights. Its replay notes each turn
and fold.

The simulator shows inside a 3D model of its device: an iPhone Duo with its hinge, an iPhone with its island and
camera, and a plain phone for an Android. The model folds, opens and turns with the simulator, and the picture fills
its screen exactly. Drag around the screen to turn the model; double-click or **Face front** turns it back. The cube
button switches between 3D and a flat frame. A computer without WebGL shows the flat frame, and one that draws WebGL
without a graphics card starts flat until you pick 3D.

### Device controls {#sim-controls}

While you have control, a toolbar beside the simulator offers these. Agents run the same as `mac sim` commands:

- Home and Rotate; Rotate right, Lock, Shake and Location under **More**
- Light or dark appearance
- Text size (`mac sim text-size extra-large`)
- Location (`mac sim location 48.8584,2.2945`)
- Posture, on an iPhone Duo: Closed, Book (half-open), Open or Laptop (half-open on its side) (`mac sim fold laptop`)
- Screenshot (`mac sim screenshot shot.png`)

## Real iPhone {#iphone}

Agents can test on a real iPhone plugged into the agents' Mac, or into a Mac that runs agents. It is off until an admin
turns it on, and one agent holds the phone at a time.

While an agent holds the phone, it can see and use anything on it. Use a spare test phone, not anyone's own.

### Set it up {#iphone-setup}

1. Plug the iPhone into the Mac with a cable and unlock it. Tap **Trust** when it asks about the Mac, then enter its
   passcode.
2. On the iPhone, open **Settings › Privacy & Security › Developer Mode**, turn it on, restart the iPhone and confirm.
   The option shows once the iPhone trusts the Mac.
3. On the Mac, open **Xcode › Settings › Accounts** and sign in with an Apple account: your team's, or a free one. With a
   free account, the app agents install lasts 7 days, and after the first agent's use you trust it once on the iPhone
   under **Settings › General › VPN & Device Management**.
4. In the fleetd app, open the Mac's page in **Settings › Workspace › Machines** and turn on **Agents may use an iPhone
   plugged into this Mac**. Only admins see the switch.

The page then shows a checklist that fills in from what the Mac sees: the iPhone plugged in and trusted, Developer Mode
on, a signing team found in Xcode, and the test runner built. Each step that is missing says how to fix it. The first
agent that borrows the phone builds the test runner, which takes a few minutes.

The checklist's last step is the Camera permission: macOS counts the iPhone's screen as a camera, so the smooth live
view needs it. The first time the phone's live view opens with the phone on its cable, the Mac asks whether
fleetd-frames may use the camera: click **Allow** at the Mac, once. Without it the live view shows screenshots, and
agents can still borrow the phone. A fleetd update that rebuilds fleetd-frames asks again.

Keep the iPhone unlocked while agents use it: set **Settings › Display & Brightness › Auto-Lock** to Never, and keep it
on its cable.

### How agents use it {#iphone-use}

`mac phone start` lends the phone to the agent, and `mac phone end` gives it back. `--app <bundle id>` names the app it
tests. While the agent holds the phone, agent-device drives the phone instead of its simulator, and in `mac run`
`$FLEETD_MAC_PHONE` is the phone's id, for `xcodebuild -destination "id=$FLEETD_MAC_PHONE"`. Outside a lend,
agent-device doesn't see the phone. Agents on other machines reach it through `mac`, as they do simulators.

- Agents get the phone in the order they asked. A person who clicks **I'm using it** goes ahead of every agent.
- A lend ends at `mac phone end`, when the agent's task ends, or after 10 minutes with no `mac` command.
- While the phone is locked or unplugged, or the Mac is asleep, `mac phone start` waits in line and says why, and
  agent-device commands fail with a plain line saying so.

### The Phone tab {#iphone-tab}

While a Mac's phone is turned on, the right sidebar has a **Phone** tab, apart from **Screens**. It shows whether the
phone is ready, who holds it and who waits, with **End** to end a lend. It shows the phone live, and recent uses with
their replays. In the phone app, open a chat's **Info** and tap **Phone**.

- On its cable, the live view is smooth video of the phone's screen, as a simulator's is, and each lend is recorded for
  its replay.
- Over Wi-Fi (a phone that trusted the Mac once on its cable), agents keep using it and the live view shows a few
  screenshots a second; the replay has no video for that time. Back on its cable, the video starts again within a
  minute.
- Take a lend over, as a simulator's screen: your taps, swipes and typing go to the phone through agent-device, each
  in about half a second to a second, and the agent waits until you hand it back.

## Turn it off {#switch}

The Mac's page in **Settings › Workspace › Machines** has **Agents may use this Mac**. Turn it off and agents' `mac`
commands say the Mac is off.

To stop using the Mac for good, click **Stop being the agents' Mac** in the fleetd app's window on the Mac.

## Checks {#checks}

The Mac's page, the menu bar icon on the Mac and `fleetd doctor` show what's wrong, each with its fix:

| Check | Fix |
|---|---|
| Accessibility, Screen Recording | Turn on **fleetd** in System Settings › Privacy & Security |
| Screen capture | Click **Allow** in macOS's prompt |
| Developer tools | The [Xcode block](#xcode) |
| Xcode | Install it from the App Store, or select it with `sudo xcode-select -s` |
| iOS runtime | `xcodebuild -downloadPlatform iOS` |
| Screen saver, screen lock, sleep | [Screen lock and sleep](#awake) |
| Notifications | Allow fleetd in System Settings › Notifications |
| Local Network | For a local workspace, check fleetd in Privacy & Security › Local Network and check the connection |
| Automation, Full Disk Access | Not required: fleetd uses Accessibility and its own files. Leave these off. |
| Command Line Tools | `xcode-select --install` |
| Tools | The Mac must reach nodejs.org and npmjs.org |
| CocoaPods | [Install with Homebrew](#cocoapods) if automatic installation fails |
| Disk | [Disk space](#disk) |
| Tailscale (only on a Mac that has it) | Choose **Connect** in Tailscale and enable **VPN On Demand** to reconnect after a restart |

If the workspace uses a Tailscale address, the agents’ Mac asks macOS once at node startup to reconnect the
existing, enabled Tailscale VPN. It skips this if another VPN is connected or connecting. It never signs in, changes
VPN settings or reconnects after you disconnect a working session.

macOS asks again for Screen Recording from time to time. If a permission still reads off, run `fleetd node restart`
on the Mac.

### Xcode missing {#no-xcode}

The Mac joins without Xcode. Only builds and simulators wait for it, and the check turns green by itself once Xcode
is installed and selected.

## Disk space {#disk}

Each agent's folder on the Mac holds its pushed work, its own DerivedData and its job logs. It goes once its task
ends, with any job, simulator or program the task left running, a server or browser in the background too. A program
fleetd can't tell is that task's keeps running, and the node's log names it. Each agent keeps its last 20 job logs,
each up to 256 MB.

Agents' folders are in `~/work.noindex`, a name macOS doesn't index for search; `~/work` is a link to it. Below 50 GB
free, fleetd asks macOS to give back what its search index still holds of files long gone.

Below 30 GB free, fleetd frees old builds and the caches agents' tools fill (packages, browsers, compiled modules),
empties the simulators' logs and resets simulators nobody used for 3 days, except its own and those a task made. It
also stops keeping spare simulators warm. It starts another spare only when
at least 30 GB would remain after all reservations, including the spare's own 4 GB. If a task on another computer
only waits on GitHub checks or a merge, fleetd can free its idle Mac DerivedData without removing its checkout.

When a build has no room, fleetd also frees what other tasks' builds can make again, longest unused first: the build
products in DerivedData, other build output git ignores, and caches in the agent's own home. A task keeps all of it
while it has a step, a job, a simulator or an open file on the Mac, and for 10 minutes after its last step. Its source,
commits, `node_modules`, Pods, results and logs always stay, and a build folder that holds an `.xcresult` or is a link is
left alone. The task's next job's log says what went.

Each Xcode build reserves 7 GB and each simulator boot reserves 4 GB until it finishes. If those reservations together
would leave less than 20 GB free, a build waits up to 15 minutes. It says what is free and needed and until when it
waits, and starts as soon as other builds or that cleanup leave enough room. Deleting old build output in the agent's
own folder gets it going sooner. The wait goes on if the agent's own command ends or fleetd restarts:
`mac logs <job> -f` follows it. A build is refused only if there is still no room at the end. A simulator without room for its boot
[waits in line](#sim): fleetd first frees what it can, again every minute, and boots it as soon as there is room.
Below 20 GB, fleetd refuses new jobs and pushes except for disk inspection and cleanup, and starts no simulator. An
`rm -rf` in the agent's own folder always runs, if it gives plain full paths and nothing is chained to it; the Mac's shared caches can be
cleaned only while no Mac job runs.

fleetd deletes only its own folders, the simulators it made, and what can be made again. Free anything else yourself. Simulators no installed
Xcode can run take the most room:

```sh
xcrun simctl delete unavailable
```

## What agents share {#shared}

Every bot's agents use the same Mac account, so they can see each other's files on it. Put nothing there you wouldn't
give every bot, or use [a user of its own](#own-user).

## node.json {#node-json}

| Key | Does |
|---|---|
| `"agentsMac": true` | Makes this Mac the agents' Mac. Set by `--mac`. |
| `"mac": {"simulators": N}` | How many simulators run at once, unless **iOS simulators at once** is set |
| `"ios": {"deviceType": "…"}` | The default simulator model |
| `"ios": {"warm": N}` | How many simulators the Mac [keeps ready](#sim-pool): 3 unless set |
