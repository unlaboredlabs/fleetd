---
title: Model endpoints
description: Add any model endpoint with an address and a key, and run leads and agents on its models.
---

An endpoint is an address that serves models: a service that offers many companies' models, your company's gateway, or
a server on your own network. Add it once, switch on the models you want, and pick them like any other.

An endpoint works with fleetd when it speaks one of three common formats: OpenAI's chat completions, OpenAI's Responses
or Anthropic's Messages. You don't choose one: the test finds it.

## Add an endpoint {#add}

An owner or admin does this once for the workspace, in the desktop app, or in the web app on fleetd cloud. This example
adds OpenRouter; any other endpoint works the same way, with its own address and key. On a server of your own with no
screen, `fleetd init --step claude` asks for the same things in the terminal: choose **Your own endpoint**.

1. Make an API key on OpenRouter's site, under **Keys**.
2. In fleetd, open **Settings › AI & models** and press the plus beside **Providers**.
3. Fill in the page:
   - **Address**: `https://openrouter.ai/api/v1`. Most addresses end in `/v1`.
   - **Key**: the one you made. Leave it empty for an endpoint that needs none.
   - **Name**: what you want to see in the menus, such as `OpenRouter`.
4. Press **Test and add**. fleetd reads the endpoint's list of models and sends one tiny request, which can cost a
   fraction of a cent.

If the test fails, the page says why under the field to correct, and nothing is saved. An endpoint that doesn't list its
models asks for one model's ID and how much it reads at once, and tests with that.

The key is sealed to your machines, and no one sees it again. Agents never get it: fleetd adds it to their requests on
the way out.

The address must start with `https://`. Plain `http://` works only for your own network. On fleetd cloud an endpoint is
either on the public internet or on your own tailnet.

## Switch models on {#models}

A new endpoint opens on its models, all off. Only the ones you switch on show up in the menus.

- **Find one**: type part of its name, its ID or its maker.
  A model the list gives no name shows the last part of its ID.
- **Add one that isn't listed**: type its whole ID and press **Add**. fleetd asks how much it reads at once and tests
  it.
- **Change one**: press its name. Its page has its reasoning levels, how much it reads at once and its price.

A model needs to call tools and to read at least 32,000 tokens at once. If the endpoint doesn't say how much a model
reads, its page asks before you switch it on. If the endpoint doesn't say which reasoning levels it takes, switch on the
ones it does.

The first message to a bot is about 20,000 tokens: use a GPU or a hosted model. On a CPU alone, reading it can take
longer than the 10 minutes of silence after which fleetd stops a turn.

Then pick a model for **Leads** or **Agents** as on [Models and agent limits](/docs/models#picks). The menus list each
endpoint's models under its name, so the same model on two endpoints is two entries. **Leads** on Auto runs on
one of them only when no model of Claude, Google Antigravity, OpenAI or Grok Build is on. On the phone you can pick
these models for a message or a review; adding an endpoint needs a computer.

The menus have these models only while one of your machines is online, as that is where they run.

Work on these models runs in OpenCode, which fleetd installs and keeps to itself: a repo's own OpenCode settings and
plugins aren't loaded.

## What it costs {#cost}

The endpoint bills your key. **Usage** counts these models at the price the endpoint publishes. Where it publishes none,
or a call ends without its cost, it says **Cost unknown**.

## When something is wrong {#problems}

A problem stops only the work on that endpoint. Its line under **Providers** says what is wrong, and its page has the
way out.

| fleetd says | Do this |
|---|---|
| Key refused | Press **Replace key** and paste a working one. |
| No credit | Add credit where you got the key, then press **Test again**. |
| At its limit | Wait: work goes on when the limit resets. **Test again** checks now. |
| No answer | Check that the server is up and its address is right, then press **Test again**. |
| No longer listed, on a model | The endpoint stopped offering it. Pick another model where it was used, then remove it from its own page. |

## Change or remove one {#remove}

On the endpoint's page, the menu has **Edit…** and **Remove…**. An edit is tested before it is saved, and the saved key
stays unless you type another. When the address moves to another host, type its key: the saved one is never sent there.

Removing an endpoint removes its key and its models. A pick that named one of them goes back to **Auto** and says which
model it was. It never moves to another endpoint's copy of the same model.

Everyone else in the workspace sees the endpoints, their problems and the models that are on, and can't change them.
