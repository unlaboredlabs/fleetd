---
title: Models and agent limits
description: Choose models for leads, coding agents and reviewers, connect providers and limit how many agents run in parallel.
---

Each bot runs as many agents at once as you allow, each on a model you choose. Anthropic models run through Claude Code, OpenAI models through Codex and Google models through Antigravity.

## How many agents at once {#max-agents}

1. Open **Settings › Bots** and pick the bot.
2. On **General**, under **Models & limits**, find **Agents at once**.
3. Drag the slider. It applies when you let go, with Undo.

**Use the default** goes back to the machine's limit. The lead never counts toward it.

Each machine has its own limit too. By default it's what the machine fits: about one agent per CPU and 2 GB of memory each, at most 64. Owners and admins change it under **Settings › Workspace › Machines** › the machine › **At once**.

The slider goes up to the workspace's **Max agents for all bots**: the most agents all bots together run at once (unset, the slider stops at 64 or what the machines fit, if more). Owners and admins raise it, up to 1000, under **Settings › Workspace › Machines** › **Max agents for all bots**.

When the limit is reached:

- New agents wait in line and start as soon as a running one finishes. Nothing fails.
- Lowering the limit stops nothing. Running agents finish; new ones wait.
- Reviews that hold up a merge go first, so merging never stalls.

From a terminal:

```sh
fleetd project set devbox/storefront --max-agents 3
fleetd project set devbox/storefront --max-agents default
```

## Start from a recommended setup {#setup}

With Claude or OpenAI connected, **Settings › AI & models** starts with **Recommended setup**: who leads, who works and
who reviews, from fleetd's own setups that fit the companies you've connected.

**Turn on** first shows what would change, and nothing changes until you confirm:

- **Leads** is pinned to the setup's model at high, and **Agents** goes to **Auto**, so the lead picks for each piece of
  work.
- The models it names are switched on.
- Its rules go into [memory](/docs/memory) as plain lines you can read, change and undo: your own memory when you're the
  only person in the workspace, otherwise each bot's, new bots included.
- Lines already in memory that speak of models or reasoning levels are listed, each with **Keep** or **Replace**. They
  stay unless you pick **Replace**.

Running agents keep their model, and a lead that is already running follows the rules from its next start. A bot with a
model pick of its own keeps it.

**Turn off** takes out the rules it added, leaving any you've changed since. It puts back the lines you let it replace
and the picks from before. Models it switched on stay on. If something changes later, such as another Leads pick, the
section says what no longer matches. When fleetd recommends something newer, your setup stays as it is until you change
it.

Only owners and admins turn a setup on or off; everyone else sees which one is on.

## Which model they run on {#picks}

Every lead and agent runs on a model at a reasoning level: a higher level thinks longer, slower and more thoroughly.
Two picks decide which, both in **Settings › AI & models**:

- **Leads**: what each bot's lead runs on.
- **Agents**: what the agents it starts run on, reviews included.

Both start on **Auto**:

- **Leads** on Auto run on the strongest model switched on, of a company you've connected: Claude first, then Google
  Antigravity, then OpenAI, then Grok Build.
- **Agents** on Auto: the lead picks a model for each piece of work. fleetd tells it which models are switched on and
  what each is for: the strongest for design and anything subtle, a faster one for a small, clear change. Reviews run
  on the strongest.

Each pick is one menu: **Auto** first, then the models switched on, by company, each by its name. Type to search by
name, company or ID. The row under the pointer shows the reasoning levels that model takes: click one to pin the model
at that level, or click the row to keep the level you had. With the keys, ↑ and ↓ move, ← and → change the level, and
Enter picks. A model Claude refused for your account says so until you pick it again.

### Which models are on {#models-on}

**Settings › AI & models** has a line under **Providers** for each company. Open a connected one to see its current
models from fleetd's own list, only those the workspace's key can use where the company lists them. Older models, aliases and
routing variants aren't listed; add any of them by ID (below). Each model has a switch. Only
models that are on show in the menus, in the lead's list of models, and under Auto. The newest Opus, Fable and Gemini
Neon start on, as does each company's newest flagship (for OpenAI, the newest GPT Sol).

Gemini Helium needs a Google sign-in that offers it. Antigravity 1.6.7 can't run Helium with a Gemini API key.
If the workspace has a Gemini key, Auto and the model menus skip Helium even when someone has signed in.

To use a model the list doesn't have, type its ID under **Add a model ID** and pick **Test and add**. When the
workspace's key has a models list that names the ID as a chat model, fleetd adds it at once, with no paid call: Google's
list says which models are chat models, and so does Anthropic's own. Otherwise (an image or embedding model, OpenAI's
list, a proxy's list) it makes one tiny call on it and saves it only if that works. For OpenAI the call goes on the
workspace's OpenAI key, or on a ChatGPT sign-in when there is no key or the key can't be used (out of credit, refused).
If the provider has no model by that ID, fleetd says so and names the model you probably meant (`gpt-astra-6.3`: "Did
you mean gpt-6.3-astra?"); otherwise it shows the provider's own words, and says plainly when the call was turned down
for credit or billing rather than for the ID. An ID behind your proxy's
routing prefix works too: `cyber/claude-mythos-5-2` is listed under Claude, prefix and all, and called as typed. For
Google or OpenAI, put the runner's prefix in front (`antigravity/cyber/gemini-5-neon`, `openai/cyber/gpt-7`). An added
ID runs even when the provider's models list leaves it out. **Remove** beside an added ID takes it off the list.

Only owners and admins switch models and add IDs; everyone else sees the lists. A pick on a model switched off later
keeps running on it, and its row says so, as does one on a model no longer listed; one on a company no longer
connected says that instead.

Models from anywhere else, such as OpenRouter or a server of your own, come from an endpoint you add with its address and
a key: see [Model endpoints](/docs/model-endpoints). To start a coding tool with command-line flags or environment
variables of your own, see [Flags and variables](/docs/flags-and-variables).

### One bot's own {#bot-models}

A bot can override either pick: **Settings › Bots** › *your bot* › General, under **Models & limits**. Its pickers start on
**Workspace's**, which follows the workspace's pick; picked again, the bot follows the workspace's once more.

Tell the lead in chat which model suits which work, for example “Use Sonnet for doc fixes.” The lead saves this in
[memory](/docs/memory). Your rules take precedence over fleetd's default guide.

From a terminal, after `fleetd login`:

```sh
fleetd project models                                        # the workspace's picks and the models listed
fleetd project models --leads "Opus 5.6" --reasoning high    # pin the workspace's Leads pick
fleetd project models devbox/storefront --agents auto        # the bot's own Agents pick
fleetd project models devbox/storefront --agents workspace   # back to the workspace's
```

### Count one bot's requests in CLIProxy {#usage-tags}

If your workspace already uses CLIProxy, add `CLIPROXY_USAGE_TAGS` to the bot's [Vault](/docs/vault) as a **plain**
variable with value `1`. Start a fresh lead and new agents. A thread keeps its original setting when it resumes.
Remove the variable to turn tagging off for new threads. Machines that don't support tags need an update before
they can start a tagged thread.

The bot's lead, writers, reviewers and screen checks send `fleetd-bot/<bot-id> fleetd-session/<thread-id>` at the
end of the model request's `User-Agent`. These are the bot's project ID and the fleetd thread ID, not the checkout
or the provider's conversation ID. The endpoint can see both IDs. This doesn't change accounts or route a direct
sign-in through the proxy. Use the workspace's proxy accounts for all the work you want to count.

In the CLIProxy console's usage database, bind `:bot` to the bot ID. Each row is an upstream attempt. As in the
console, a retry after a failed attempt with the same request ID adds tokens but not another client request.
To count one thread, also filter on its full `fleetd-session/` tag.

```sql
WITH calls AS (
  SELECT total_tokens, request_id, lag(failed, 1, 0) OVER (PARTITION BY request_id ORDER BY id) AS retry
  FROM requests
  WHERE instr(user_agent, 'fleetd-bot/' || :bot || ' fleetd-session/') > 0
)
SELECT count(*) AS attempts, count(*) FILTER (WHERE coalesce(request_id, '') = '' OR retry = 0) AS requests,
       coalesce(sum(total_tokens), 0) AS tokens
FROM calls;
```

### When a change applies {#pick-changes}

A new Agents pick applies to new agents. Running agents keep their model.

Changing **Leads** switches the affected leads automatically, even mid-turn. Each keeps its chat, memory,
orders and running agents. The new model takes over at once: a request the old one was still working on goes
to it, and an idle bot's new lead waits for your next message. Messages you send during the switch wait for
the new lead. A bot with its own pick doesn't follow a change to the workspace default.

If the computer is offline, the switch resumes when it reconnects. If the selected model can't start,
fleetd keeps your choice instead of substituting another model. Check the computer and account in Settings,
then select the model again or choose another one.

### From profiles {#from-profiles}

Workspaces from before Settings › AI & models had profiles. Nothing you set is lost:

- The lead's profile, the workspace's and each bot's own, became its **Leads** pick.
- A default profile you changed became the **Agents** pick; the shipped one became Auto.
- **Which profile for what** moved to memory.
- **Allowed profiles** are gone. A bot that allowed exactly one profile besides the default has that one as its own
  **Agents** pick.
- Each person's **Runs on** choice is gone: fleetd runs your work on your plan, then on the workspace's key.

## Grok Build {#grok-build}

In **Settings › AI & models**, find **Grok Build** under **Providers**. Choose one of two ways to connect:

- **Sign in**. Open the link, sign in on Cursor's page for Grok Build and approve access.
  Leave Settings open. It updates automatically; there's no code to paste. Cancel discards the pending sign-in.
- **Use an API key**. An owner or admin can paste a key from **API Keys** in the xAI Console (`console.x.ai`)
  and press **Save**. The app seals it and tests it. xAI bills the key's account separately.

Grok Build is included in [The X Subscription](https://docs.grok.com/build/agents-window/help/account-and-billing/pricing)
(Plus, Premium, Super and Ultra). Legacy Grok Build plans also work. If you have an older SuperGrok or X Premium
subscription, check that your account has Grok Build access. You may need to link your accounts or switch plans.

Pick **Grok 4.7** for a lead, writer or reviewer. To use **Grok 4.6**, open the row and switch it on first.
**Grok 5 Beta** is also on by default when your workspace's xAI key lists it. It takes text and images,
has a 576,000-token context window and offers low, medium (default), high and max reasoning.
Choosing it is optional. Your existing picks stay the same.

fleetd installs the official Grok Build CLI and lets it refresh your sign-in. Your work uses your subscription first.
If you reach its usage limit, work can continue on a workspace key you're allowed to use. Otherwise fleetd tells you
the limit was reached. Wait for usage to reset or check your plan in Grok Build. In the row's **⋯** menu an admin can
test, replace or remove the key and choose whether members can use workspace keys.

An xAI key doesn't sign you in to X. X Search can find public posts; it can't post as your account or give agents
unlimited X API access.

## Gemini models {#gemini}

Leads and agents can run on Google's Gemini models through Antigravity, Google's coding agent.

1. Open **Settings › AI & models** and find **Google Antigravity**.
2. Sign in with your Google plan, or add a **Gemini API key** for the whole workspace.
3. Pick a Gemini model for **Leads** or **Agents**, or leave them on Auto: on Auto, a lead may pick Gemini for a
   piece of work.

Agents on Gemini run on your own machines or, on fleetd cloud, on [fleetd's computers](/docs/cloud-machines). A `GEMINI_API_KEY` or `GOOGLE_API_KEY` saved in a bot's [Vault](/docs/vault) goes to its shell commands only; the agent's own model calls keep using your workspace's login or key.

Antigravity shows its model only about 60 KB of MCP tools, and a server like Paper has 55 KB on its own. So agents on
Gemini get every one of the bot's servers through two small tools: one searches the servers' tools and gives the
model the ones it needs, the other runs them. Every server stays reachable, however many tools it has.
