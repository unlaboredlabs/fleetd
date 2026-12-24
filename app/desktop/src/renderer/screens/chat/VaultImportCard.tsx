// A lead's proposal to bring items from the person's 1Password into the vault, as a card in its chat (a system
// message's `vaultImport`, vault-design §6), as the phone shows it: why it asks, each item with its kind and site,
// ticked, where they go, and Import and Dismiss. Import is the one confirm the vault has: the items are read on
// a machine holding the person's token and sealed to the hub there, so no value reaches the app, the chat or the lead.
// Where they go is the proposal's (the team vault, or a project's variables): the import names no scope of its own.
// Answered while its chat is open it stays the card it was, how it went in the answers' place; answered earlier, one quiet
// line.
import { useEffect, useState, type ReactNode } from "react";
import type { VaultImportCard } from "../../../shared/contracts";
import { Button, Checkbox, Text } from "../../ui";
import { Ask, Decide, Said } from "../inline/Ask";
import { marks } from "../inline/Exact";
import { sealed, useKey } from "../inline/InlineChatItem";
import { patchLocal, useLocal } from "../inline/local";
import { useHubCall, useRefetch } from "../settings/hub";
import { importOutcome, kindWords } from "../settings/vaultModel";
import { VAULT_READS, vaultError } from "../settings/vaultParts";
import a from "../inline/Ask.module.css";
import g from "../inline/GoogleAsk.module.css";
import s from "./view.module.css";

/** Reading items from 1Password may install its SDK on a machine first. */
const ONEPASSWORD_MS = 240_000;

export function VaultImportCardView({ card, at, asker, face }: { card: VaultImportCard; at: string; asker?: string | undefined; face?: ReactNode }) {
  const call = useHubCall();
  const refetch = useRefetch();
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<"import" | "dismiss" | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  // The hub's answer arrives as the message's new state; until then the card says what was done.
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  const outcome = card.state === "open" ? answered : importOutcome(card);
  const key = useKey(card.proposalId);
  const open = card.state === "open";
  const stay = useLocal(key).stay || open;
  useEffect(() => {
    if (open) patchLocal(key, { stay: true });
  }, [open, key]);

  if (outcome !== undefined && !stay) {
    return (
      <div className={s.event}>
        <Text size="xs" tone="quiet">
          {outcome}
        </Text>
        <span className={s.eventTime}>{at}</span>
      </div>
    );
  }

  const ticked = card.items.filter((i) => !unticked.has(i.ref));
  const run = (what: "import" | "dismiss") => {
    setBusy(what);
    setProblem(null);
    const done =
      what === "dismiss"
        ? call("vault_import", { proposalId: card.proposalId, dismiss: true }).then(() => "Not imported")
        : call("vault_import", { proposalId: card.proposalId, refs: ticked.map((i) => i.ref) }, { timeoutMs: ONEPASSWORD_MS }).then((out) => {
            if (out.errors.length > 0) setProblem(out.errors.map((e) => `${card.items.find((i) => i.ref === e.ref)?.title ?? e.ref}: ${e.message}`).join(" "));
            refetch([...VAULT_READS]);
            return importOutcome({ state: "imported", imported: out.items.length });
          });
    done.then(
      (line) => {
        setBusy(null);
        setAnswered(line);
      },
      (e: unknown) => {
        setBusy(null);
        setProblem(vaultError(e));
      },
    );
  };

  const n = card.items.length;
  return (
    <section className={g.card} aria-label="Import from 1Password" data-vault-import={card.proposalId} data-answered={outcome !== undefined || undefined}>
      <Ask
        who={asker ?? "The lead"}
        face={face}
        wants={`${outcome === undefined ? "wants" : "asked"} to bring ${n === 1 ? "an item" : `${String(n)} items`} from 1Password`}
        sign={card.scope === "project" || card.scope === "order" ? "variables" : "vault"}
        decide={
          outcome !== undefined ? (
            <Decide said={problem === null ? outcome : `${outcome}. ${problem}`} tone={problem === null ? "quiet" : "danger"} />
          ) : (
            <Decide said={busy === "import" ? "Importing…" : busy === "dismiss" ? "Dismissing…" : (problem ?? undefined)} tone={problem === null ? "quiet" : "danger"}>
              <Button variant="primary" disabled={busy !== null || ticked.length === 0} onClick={() => run("import")}>
                {ticked.length === n ? "Import" : `Import ${String(ticked.length)}`}
              </Button>
              <Button variant="quiet" disabled={busy !== null} onClick={() => run("dismiss")}>
                Dismiss
              </Button>
            </Decide>
          )
        }
        aside={sealed("Never seen by the bot")}
      >
        {card.why.trim() === "" ? null : <Said text={card.why} draw={marks} />}
        <div className={a.picks} role="group" aria-label="Items">
          {card.items.map((i) => (
            <Checkbox
              key={i.ref}
              label={marks(i.title)}
              description={
                <>
                  {kindWords(i.kind).one}
                  {i.site === undefined || i.site === "" ? null : (
                    <>
                      <span className={s.srOnly}> · </span>
                      <span className={a.site}>{i.site}</span>
                    </>
                  )}
                </>
              }
              checked={!unticked.has(i.ref)}
              disabled={busy !== null || outcome !== undefined}
              onCheckedChange={(c) =>
                setUnticked((was) => {
                  const next = new Set(was);
                  if (c === true) next.delete(i.ref);
                  else next.add(i.ref);
                  return next;
                })
              }
            />
          ))}
        </div>
      </Ask>
    </section>
  );
}
