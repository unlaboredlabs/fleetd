// Settings › Workspace › People's Sign-in, on a fleetd cloud workspace, for its owners and admins (the workspace refuses
// anyone else): the one sign-in method its admins and members must use, from each person's next sign-in, and that
// owners are let in however they sign in (said in the method's hint); its email domains, each added and verified on
// WorkOS's domain verification page, which the workspace's answer opens in the browser (main: src/main/cloud/signin.ts);
// whether people of its verified domains join by themselves; and the company's own sign-in, connected and tested on
// pages the workspace opens the same way, once fleetd's team has switched it on (one line says where to ask until then).
// It was a page of its own once: a link to it lands
// here. A self-hosted workspace has none of it: its sign-in is its own.
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import type { PairFailure } from "../../../shared/pairing";
import {
  atDomains,
  companyLine,
  domainWord,
  outsideLine,
  requireChoice,
  requireChoices,
  requireLine,
  requireOf,
  verifiedDomains,
  type SigninChange,
  type SigninCompany,
  type SigninState,
} from "../../../shared/signin";
import { Button, Select, toast } from "../../ui";
import { useHub } from "../../src/data/react";
import { Part } from "../settings/Frames";
import { GroupNote, Notice, SettingsRow, SettingsSection, SwitchRow } from "../settings/parts";

const said = (f: PairFailure): string => (f.fix === undefined ? f.message : `${f.message} ${f.fix}`);

export const signinKey = (hub: string) => ["cloud_signin", hub] as const;

/** The workspace's sign-in, read on opening the page and on coming back to it: a domain is verified in the browser. */
function useSignin(enabled: boolean) {
  const hub = useHub().id;
  return useQuery({
    queryKey: signinKey(hub),
    enabled,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: true,
    queryFn: async (): Promise<SigninState> => {
      const out = await window.fleetd.cloud.signin(hub);
      if (!out.ok) throw new Error(said(out.failure));
      return out.signin;
    },
  });
}

/** People's sign-in sections, on a fleetd cloud workspace; nothing on a self-hosted one. */
export function Signin() {
  const cloud = useHub().cloud === true;
  const read = useSignin(cloud);
  if (!cloud) return null;
  return (
    <Part reveal="hub.signin" screen="settings.hub.signin">
      {read.isPending ? (
        <SettingsSection title="Sign-in">
          <GroupNote>Loading…</GroupNote>
        </SettingsSection>
      ) : read.isError ? (
        <SettingsSection title="Sign-in">
          <GroupNote
            tone="danger"
            action={
              <Button size="sm" onClick={() => void read.refetch()}>
                Try again
              </Button>
            }
          >
            {`Couldn't read the workspace's sign-in: ${read.error.message}`}
          </GroupNote>
        </SettingsSection>
      ) : (
        <SigninBody state={read.data} />
      )}
    </Part>
  );
}

type Page = "domain" | "setup" | "test";

/** The domains' page, the company sign-in's or its test, asked for on each press (its address lasts minutes); a refusal is a toast. */
function usePages() {
  const hub = useHub().id;
  const [busy, setBusy] = useState<Page | null>(null);
  const open = (page: Page) => {
    setBusy(page);
    const { cloud } = window.fleetd;
    void (page === "domain" ? cloud.signinDomain(hub) : cloud.signinCompany(hub, page))
      .then((out) => {
        if (!out.ok) toast({ title: out.failure.message, description: out.failure.fix, tone: "danger", key: `signin-${page}` });
      })
      .finally(() => setBusy(null));
  };
  const button = (page: Page, label: string) => (
    <Button size="sm" disabled={busy !== null} onClick={() => open(page)}>
      {busy === page ? "Opening…" : label}
    </Button>
  );
  return { button };
}

/** A change to the method or the domain switch; the answer is the whole state as kept, put in place of the read. */
function useChange() {
  const hub = useHub().id;
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const change = (what: SigninChange) => {
    setBusy(true);
    setError(null);
    void window.fleetd.cloud
      .signinSet(hub, what)
      .then((out) => {
        if (!out.ok) return setError(said(out.failure));
        client.setQueryData(signinKey(hub), out.signin);
      })
      .finally(() => setBusy(false));
  };
  return { busy, error, change };
}

function SigninBody({ state }: { state: SigninState }) {
  const pages = usePages();
  const { busy, error, change } = useChange();
  const verified = verifiedDomains(state);
  return (
    <>
      <SettingsSection title="Sign-in">
        <SettingsRow
          title="Sign in with"
          hint={requireLine(state)}
          control={
            <Select
              aria-label="Sign in with"
              value={requireChoice(state.require)}
              options={requireChoices(state)}
              disabled={busy}
              onValueChange={(v) => {
                const next = requireOf(v);
                if (next !== state.require) change({ require: next });
              }}
            />
          }
          data={{ "data-require": state.require ?? "any" }}
        />
        {error === null ? null : <GroupNote tone="danger">{error}</GroupNote>}
      </SettingsSection>
      <SettingsSection
        title="Email domains"
        hint="Each one is verified with a DNS record, so only the company that owns a domain can claim it."
        aside={state.domains.length === 0 ? undefined : pages.button("domain", "Manage domains")}
      >
        {state.domains.length === 0 ? (
          <SettingsRow title="Email domain" line="None yet" control={pages.button("domain", "Add domain")} data={{ "data-domain": "none" }} />
        ) : (
          state.domains.map((d) => (
            <SettingsRow
              key={d.domain}
              title={d.domain}
              line={domainWord(d)}
              lineTone={d.state === "verified" ? "success" : d.state === "failed" ? "danger" : undefined}
              data={{ "data-domain": d.state }}
            />
          ))
        )}
        <SwitchRow
          title={verified.length === 0 ? "Join by email domain" : `People with ${atDomains(verified)} join automatically`}
          hint="They join as members the first time they sign in, with no invite. When this is off, only invited people can join."
          line={verified.length === 0 ? "Needs a verified email domain." : undefined}
          checked={state.domainJoin}
          disabled={busy || (verified.length === 0 && !state.domainJoin)}
          onCheckedChange={(on) => change({ domainJoin: on })}
          data={{ "data-domain-join": String(state.domainJoin) }}
        />
      </SettingsSection>
      {state.company === undefined ? null : <Company state={state} company={state.company} button={pages.button} />}
    </>
  );
}

const day = (iso: string): string => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** The company's own sign-in: how it stands, and the pages that connect and test it. Requiring it is the method's choice, above. */
function Company({ state, company, button }: { state: SigninState; company: SigninCompany; button: (page: Page, label: string) => ReactNode }) {
  const lost = state.require === "company" && company.state !== "connected";
  const outside = outsideLine(state);
  const begun = company.state === "setup" || company.state === "connected";
  const canStart = verifiedDomains(state).length > 0;
  return (
    <SettingsSection
      title="Company sign-in"
      hint="People with an email of a verified domain sign in through your company's own provider. Someone removed there loses the workspace too, once it is required here."
    >
      <SettingsRow
        title={company.provider ?? "Your company's sign-in"}
        line={companyLine(state, company, day)}
        lineTone={lost ? "danger" : company.testedAt !== null && company.state === "connected" ? "success" : undefined}
        control={
          company.state === "off" ? undefined : begun ? (
            <>
              {company.state === "connected" ? button("test", "Test") : null}
              {button("setup", company.state === "connected" ? "Manage" : "Continue setup")}
            </>
          ) : canStart ? (
            button("setup", "Connect")
          ) : undefined
        }
        data={{ "data-company-signin": company.state }}
      >
        {outside === null ? null : <Notice tone="warning">{outside}</Notice>}
      </SettingsRow>
    </SettingsSection>
  );
}
