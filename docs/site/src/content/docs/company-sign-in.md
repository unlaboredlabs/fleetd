---
title: Company sign-in (SSO)
description: Connect Okta, Microsoft Entra, Google Workspace or another SAML or OIDC provider to a fleetd cloud workspace.
---

People sign in to your fleetd cloud workspace through your company's own sign-in, and lose it when they leave the
company. This page is for whoever runs that sign-in. It's for fleetd cloud only: on a workspace you run yourself, who
joins is who you invite.

## Before you start {#before}

- **Ask us to switch it on.** It's off until we do: write to support@fleetd.dev with your workspace's name.
- You need to be an owner or admin of the workspace. If you aren't, an owner can invite you.
- You need to be able to add a DNS record for your email domain, and an application in your provider.

## Connect it {#connect}

Everything is under **Settings › Workspace › People › Sign-in**.

1. **Verify your email domain.** Press **Add domain** and add the DNS record it shows. If a domain is already listed,
   the button is **Manage domains**. Only emails of a verified domain can use your company's sign-in.
2. **Connect.** Under **Company sign-in**, press **Connect** and choose your provider. The page walks you through
   making the application there. fleetd reads each person's email and name. The setup page's address works for five
   minutes; if it ran out, come back and press **Connect** again, or **Continue setup** once you have begun.
3. **Give people the application** in your provider, yourself included.
4. **Test.** Press **Test** and sign in. The test signs nobody in to fleetd. It only shows that your provider answers.
   You can require it only after a test has worked.

From now on, people can choose your company's sign-in, and other ways still work. If **Sign in with** is set to
**Google only**, they can't choose it until you change that to **Any method**, or straight to
[your company's sign-in only](#require).

To bring in everyone with your domain, switch on **People with @yourdomain join automatically**. Otherwise, invite them.

## Require it {#require}

Set **Sign in with** to **Your company's sign-in only**. If some people have an email outside your domains, the page
says how many: they lose the workspace unless they are owners.

- **People sign in again** once their last sign-in to your workspace is 24 hours old in a browser, or 7 days old in the
  desktop and phone apps. Signing in on one device counts for all of theirs, and whoever was signed in when you
  required it counts from then. Their chats and drafts stay where they were.
- **Someone you remove in your provider** is out by then. To cut them off at once, also remove them under
  **Settings › Workspace › People**. Removing them at your company stops their access here; removing them from the
  workspace also clears the copy of its chats in their browser, the next time fleetd is open there.
- **Owners can still sign in another way**, so a broken connection never locks you out. The
  [audit log](/docs/audit-log) keeps each time one does.
- **Agents and computers keep running.** They don't sign in as people.

## How people sign in {#people}

They type their work email on fleetd's sign-in page and press **Email me a code**. No code is sent yet: the next page
has **Continue with your company's sign-in**, and they press that. The first time in a browser, a page from WorkOS,
which runs these connections for us, asks them to press **Approve sign-in**. Someone who already has a fleetd account
also confirms a code we email them, once. fleetd's tile in your provider works too: it opens fleetd, which then asks
your provider.

It opens your workspace only. For other workspaces they have, they sign in the way they did before.

## If it stops working {#broken}

If your provider is down, an owner can still sign in with Google, GitHub, Apple or an emailed code. On the web app's
**Sign in to [workspace] again** page, press **Sign in another way**.

Open **Settings › Workspace › People › Sign-in**. The button under **Company sign-in** opens the
connection, to renew a certificate for example: **Manage** while it's connected, **Continue setup** if it stopped being
active, **Connect** if it was removed. Once it's connected, **Test** shows whether it works again. If you need everyone
in meanwhile, set **Sign in with** back to **Any method**. Before you do, remove anyone who has left the company under
**Settings › Workspace › People**, as someone removed only in your provider could sign in another way again.

fleetd doesn't add or remove people from your provider's directory (SCIM), and roles are set in fleetd.
