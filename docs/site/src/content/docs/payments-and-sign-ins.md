---
title: Payments and sign-ins
description: Let a bot pay with a card, fill in private details, and stay signed in to sites.
---

A bot's lead can book, buy and sign in on the web for you, and any agent can sign in. It never sees your card, your ID numbers or your passwords.

## Pay with a card {#purchases}

1. Add a card to the [Vault](/docs/vault). Use a virtual card with a monthly limit.
2. Open the bot's settings. Under **Payments**, click **Pick a card…** and choose it.

Then ask the lead to book or buy something. At the checkout:

1. The lead records the shop, the total and what's in the basket. The chat shows it.
2. fleetd fills the card into the checkout, once, on that shop only.
3. The lead checks the total and pays. The chat says "Paid 129.90 EUR at Hotel Adlon with Visa ••4242".

You aren't asked first. If your bank wants to confirm (3-D Secure, a code), the lead hands the browser to you.

**Payments** in the bot's settings lists every purchase.

### What's protected {#purchase-limits}

- The lead never sees the card's number, expiry or code. Filled fields show as dots in recordings and screenshots.
- A fill works only on the shop the lead named, within 15 minutes.
- Paying exchanges, brokers and money-transfer services is refused.

## Sign in with a secure form {#sign-in-form}

When an agent's browser reaches a sign-in page, it fills the login from the [Vault](/docs/vault) by itself. When the
vault has no login for that site:

1. The chat shows a card with the site's address and why the agent needs it. On the desktop and the web app, type the
   email or username and the password into it and click **Sign in**. Leave **Save to Vault** ticked to keep the login
   for next time.
2. For more choices, click **Other ways**. On your phone, tap **Sign in**. **Pick from 1Password** finds logins for the
   site's domain. If you haven't connected 1Password, paste your service account token in the form to connect. Choosing
   a login imports it into the team vault and fills the page.
3. Or type the login in that form and click **Submit**.

Don't want to sign in? Click **Dismiss**.

fleetd submits the form on that site. A code field appears only when the site asks for one. If it later asks for a code it texted
or emailed you, a second card asks for it the same way. Never in the chat. For a code from an authenticator app, add
the site's **Authenticator secret** in the form instead: saved with the login, fleetd fills the
[codes itself](/docs/vault#authenticator) from then on.

- The agent never sees, logs or records what you enter. From the fill on, its browser refuses reading it back.
- Values go only to the site the page was on when the agent asked, and its own frames.
- Saved, it's a login in the workspace vault for that site, and the next sign-in there needs no form.

A captcha, a passkey or approving the sign-in on another device can't be done in a form: for those the agent hands
you its browser instead.

## Private details {#secure-input}

Some forms need something only you should give, such as a passport number or a code texted to you.

1. The chat shows a card naming the site and what it needs, with a field for it.
2. Type the value on the desktop, the web app or your phone and click **Fill it in**.
3. fleetd types it straight into that field on that site, once.

Or click **Skip**: nothing is typed, and the lead is told to carry on without it.

The value never reaches the lead, the chat or any log. A detail stored in 1Password can be filled from there instead, without asking.

## Stay signed in {#sign-ins}

Every bot keeps its browser signed in. Sign in to a site once, yourself or through an agent, and every browser
session of that bot stays signed in: its lead's, its agents' and your own screens of it, on any computer, fleetd's
computers included. Sites stop treating each session as a new device.

- Each session saves the sites' cookies and site data when it ends, and every few minutes while it runs.
- The next session of the bot starts with them, before its agent gets the browser.
- Two sessions at once both save: for each cookie the newest wins, and neither drops what the other signed in to.
- They're kept in the workspace, encrypted like [vault](/docs/vault) values, for that bot alone. Other bots never get
  them. They never show in a chat, a log or a screen's recording.
- History, saved passwords and form entries aren't kept.
- An agent that needs another account on a site, such as a second person in a test, opens a clean browser: it starts
  without the bot's sign-ins and saves none.

To sign out of everything, open the bot's settings and click **Forget browser sign-ins…** under **Browser
sign-ins**. On the phone it's **Forget Browser Sign-ins…** on the bot's page. It works with every machine offline. A
session open at that moment keeps its browser but saves nothing back. To sign out of one site, ask the lead.

Deleting the bot deletes its sign-ins too.
