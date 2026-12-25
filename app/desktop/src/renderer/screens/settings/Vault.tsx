// Settings › Vault and a bot's Vault tab (vault-design §8, D492). The Vault page holds the team's logins, cards and
// addresses, which everyone on the workspace lists and every project's agents fill without
// seeing them, as Passwords lays them out: a search field and a filter by kind above the list, an item opening as its
// own page in the list's place (VaultItem.tsx, ListDetail.tsx), one plus menu to add each kind or import from 1Password (VaultForms.tsx), the trash under the list,
// and under that the items set aside for this person, only when there are some. A project's Vault tab holds its
// variables and its orders', with a plus for a variable or a pasted .env. The vault key (where it's kept, the recovery
// code, Rotate) is the foot of Settings › Vault, for the workspace's owners and admins (#/settings/hub/vault lands
// there). The lists hold metadata alone (vault_list): a value reaches this page only when the person reveals it, and
// leaves it on a timer or as soon as the window loses focus.
import { useVirtualizer } from "@tanstack/react-virtual";
import { ArrowLeft, Plus, Trash2 } from "lucide-react";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type Ref, type RefObject } from "react";
import type { VaultItemSummary, VaultStatusOutput } from "../../../shared/contracts";
import { Button, Dialog, Field, InlineCode, Input, Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger, Segmented, Select, Text, toast } from "../../ui";
import { useData, useDataLayer, useToolQuery } from "../../src/data/react";
import { useAdministers } from "../admin/role";
import { navigate } from "../shell/navigation";
import { useHubCall, useLive, useRefetch, useShown } from "./hub";
import { AddButton, GroupNote, Notice, PageHead, RowMenu, SettingsList, SettingsListRow, SettingsRow, SettingsSection, useProjects } from "./parts";
import { useReveal } from "./reveal";
import { Part } from "./Frames";
import { DeleteDialog, VaultItemPanel } from "./VaultItem";
import { KIND_ICON, useMoveSetAside, useVaultNames, VAULT_READS, vaultError } from "./vaultParts";
import { ImportDialog, PasteEnvDialog, VaultEditor } from "./VaultForms";
import {
  FILTERS,
  hasReach,
  isSetAside,
  kindOf,
  kindWords,
  listInput,
  onPage,
  orderTag,
  pageKinds,
  reachOf,
  reachWords,
  rowLine,
  sharedFrom,
  shownItems,
  SOME_BOT,
  teamServed,
  titleOf,
  vaultErrorWords,
  vaultServed,
  type Filter,
  type ItemKind,
  type Whose,
} from "./vaultModel";
import s from "./settings.module.css";
import v from "./vault.module.css";

/** What the plus menu opened. */
type Adding = { readonly kind: "item"; readonly item: ItemKind } | { readonly kind: "paste" } | { readonly kind: "import" };

const SCREEN: Readonly<Record<Whose["kind"], string>> = { team: "settings.vault", project: "settings.project-vault" };
const EMPTY_ITEMS: readonly VaultItemSummary[] = [];
/** Lists above this length virtualize rows inside the page scroller so hundreds of vault entries stay cheap. */
export const VAULT_VIRTUAL_OVER = 40;
const VAULT_ROW_ESTIMATE = 52;

/** The page an older hub shows in place of the vault. */
function NoVault({ screen }: { screen: string }) {
  return (
    <div className={s.scroll} data-screen={screen}>
      <div className={s.column}>
        <PageHead title="Vault" />
        <Text tone="quiet">This workspace has no vault yet. An owner adds it by updating the workspace with fleetd update.</Text>
      </div>
    </div>
  );
}

export function VaultPage({ whose }: { whose: Whose }) {
  const served = useData((st) => vaultServed(st.features));
  return served ? <VaultList whose={whose} /> : <NoVault screen={SCREEN[whose.kind]} />;
}

function VaultList({ whose }: { whose: Whose }) {
  const live = useLive();
  const shown = useShown();
  const team = useData((st) => teamServed(st.features));
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [trash, setTrash] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [adding, setAdding] = useState<Adding | null>(null);
  const list = useToolQuery("vault_list", listInput(whose, trash), { enabled: live, keepPrevious: true });
  const status = useToolQuery("vault_status", {}, { enabled: live });
  // The vault key, at the foot of the workspace's vault: its owners' and admins' alone.
  const admin = useAdministers();
  const listed = list.data?.items ?? EMPTY_ITEMS;
  const paged = useMemo(() => listed.filter((i) => onPage(whose, i, team)), [listed, whose, team]);
  const items = useMemo(() => shownItems(paged, filter, query), [paged, filter, query]);
  const setAside = useMemo(() => (whose.kind === "team" && !trash ? listed.filter((i) => isSetAside(i, team)) : []), [whose, trash, listed, team]);
  // The item's page takes the list's place, so it opens whatever the search and the filter show of the list: an item
  // just added that they hide still opens.
  const opened = open === null ? null : (paged.find((i) => i.itemId === open) ?? null);
  const ref = useReveal<HTMLDivElement>("vault.import");
  const scrollRef = useRef<HTMLDivElement>(null);
  const names = useVaultNames();
  const projectName = names.project;
  // A variable another bot shares with this bot's page: that bot's name.
  const fromName = useCallback(
    (item: VaultItemSummary) => {
      const r = sharedFrom(whose, item);
      return r === undefined ? undefined : (projectName(r.machineId, r.projectId) ?? SOME_BOT);
    },
    [whose, projectName],
  );
  const tagOf = (item: VaultItemSummary) => orderTag(item, names.order)?.tag ?? (fromName(item) === undefined ? undefined : `From ${fromName(item) ?? ""}`);
  const toggleTrash = useCallback(() => {
    setTrash((t) => !t);
    setOpen(null);
  }, []);

  return (
    <div ref={scrollRef} className={s.scroll} data-screen={SCREEN[whose.kind]}>
      <div className={s.column}>
        <PageHead title="Vault" />
        {status.data === undefined ? null : <StatusNote status={status.data} whose={whose} />}
        <SettingsSection title={trash ? "Trash" : whose.kind === "project" ? "Variables" : "Vault items"}>
          <div className={v.bar} ref={ref}>
            <Input className={v.search} type="search" aria-label="Search the vault" placeholder="Search" value={query} onChange={(e) => setQuery(e.target.value)} />
            {whose.kind === "team" ? <Segmented label="Kind" options={FILTERS} value={filter} onChange={setFilter} /> : null}
            {/* The trash only restores and deletes: nothing is added to it. */}
            {trash ? null : <AddMenu whose={whose} live={live} onPick={setAdding} />}
          </div>
          {opened === null ? null : (
            <VaultItemPanel
              key={opened.itemId}
              back="Vault"
              listed={opened}
              onGone={() => setOpen(null)}
              onClose={() => setOpen(null)}
              from={fromName(opened)}
              notUsed={notUsedLine(opened, listed, fromName)}
            />
          )}
          {!shown ? (
            <GroupNote>Not connected. Connect to a workspace to see its vault.</GroupNote>
          ) : list.isLoadingError ? (
            <SettingsRow
              title="Couldn't read the vault"
              line={vaultError(list.error)}
              lineTone="danger"
              control={<Button onClick={() => void list.refetch()}>Try again</Button>}
            />
          ) : list.data === undefined ? (
            <GroupNote>Loading…</GroupNote>
          ) : (
            <SettingsList label={trash ? "Trash" : "Vault items"}>
              {items.length === 0 ? (
                <GroupNote action={trash || query.trim() !== "" ? null : <EmptyAdd whose={whose} filter={filter} onPick={setAdding} />}>
                  {emptyLine(trash, query, filter, whose)}
                </GroupNote>
              ) : null}
              {items.length > VAULT_VIRTUAL_OVER ? (
                <VirtualVaultRows
                  items={items}
                  scrollRef={scrollRef}
                  open={open}
                  tagOf={tagOf}
                  onOpen={setOpen}
                  layoutKey={`${opened === null ? 0 : 1}:${status.data === undefined ? 0 : 1}:${status.data?.locked ? 1 : 0}:${status.data?.keyMissing ? 1 : 0}:${trash ? 1 : 0}`}
                />
              ) : (
                items.map((item) => (
                  <Row
                    key={item.itemId}
                    item={item}
                    tag={tagOf(item)}
                    unused={item.shadowedBy !== undefined}
                    current={item.itemId === open}
                    onOpen={setOpen}
                  />
                ))
              )}
              <SettingsListRow
                name={trash ? "Back to the vault" : "Trash"}
                label={trash ? "Back to the vault" : "Trash"}
                icon={trash ? <ArrowLeft /> : <Trash2 />}
                hint={trash ? undefined : "Deleted items, kept for 30 days."}
                open={{ onClick: toggleTrash }}
              />
            </SettingsList>
          )}
        </SettingsSection>
        {setAside.length === 0 ? null : <SetAsidePart items={setAside} />}
        {whose.kind === "team" && !trash && admin && status.data !== undefined ? (
          <Part reveal="hub.vault" screen="settings.hub.vault">
            <KeyPart status={status.data} />
          </Part>
        ) : null}
      </div>
      {adding?.kind === "item" ? <VaultEditor whose={whose} kind={adding.item} onClose={() => setAdding(null)} onSaved={(item) => (setAdding(null), setTrash(false), setOpen(item.itemId))} /> : null}
      {adding?.kind === "paste" ? <PasteEnvDialog whose={whose} items={listed} onClose={() => setAdding(null)} /> : null}
      {adding?.kind === "import" ? <ImportDialog onClose={() => setAdding(null)} /> : null}
    </div>
  );
}

const emptyLine = (trash: boolean, query: string, filter: Filter, whose: Whose): string =>
  trash
    ? "The trash is empty. Deleted items stay here for 30 days."
    : query.trim() !== ""
      ? "Nothing matches."
      : filter !== "all"
        ? `No ${kindWords(filter).plural.toLowerCase()} yet`
        : whose.kind === "project"
          ? "No variables yet"
          : "Nothing in the vault yet";

/** An empty list's own add, beside its words: the one kind its filter shows, else the plus's menu under a label. */
function EmptyAdd({ whose, filter, onPick }: { whose: Whose; filter: Filter; onPick: (a: Adding) => void }) {
  if (filter !== "all") {
    return (
      <Button icon={<Plus size={16} aria-hidden />} onClick={() => onPick({ kind: "item", item: filter })}>
        {`Add ${kindWords(filter).one.toLowerCase()}`}
      </Button>
    );
  }
  return <AddMenu whose={whose} live onPick={onPick} label={whose.kind === "project" ? "Add variable" : "Add to the vault"} />;
}

function VirtualVaultRows({
  items,
  scrollRef,
  open,
  tagOf,
  onOpen,
  layoutKey,
}: {
  items: readonly VaultItemSummary[];
  scrollRef: RefObject<HTMLDivElement | null>;
  open: string | null;
  tagOf: (item: VaultItemSummary) => string | undefined;
  onOpen: (id: string) => void;
  layoutKey: string;
}) {
  const anchorRef = useRef<HTMLDivElement>(null);
  const [scrollMargin, setScrollMargin] = useState(0);
  useLayoutEffect(() => {
    const scroller = scrollRef.current;
    const anchor = anchorRef.current;
    if (!scroller || !anchor) return;
    const next = anchor.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
    setScrollMargin((prev) => (Math.abs(prev - next) < 1 ? prev : next));
  }, [scrollRef, layoutKey]);
  // TanStack Virtual returns a mutable instance the React Compiler can't memoize; this component opts out of it.
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: items.length,
    getScrollElement: () => scrollRef.current,
    getItemKey: (index) => items[index]?.itemId ?? index,
    estimateSize: () => VAULT_ROW_ESTIMATE,
    overscan: 6,
    scrollMargin,
    initialRect: { width: 800, height: 600 },
  });
  const virtualItems = virtualizer.getVirtualItems();
  const first = virtualItems[0];
  const last = virtualItems[virtualItems.length - 1];
  const padTop = first ? Math.max(0, first.start - scrollMargin) : virtualizer.getTotalSize();
  const padBottom = last ? Math.max(0, virtualizer.getTotalSize() - (last.end - scrollMargin)) : 0;
  return (
    <>
      <div ref={anchorRef} aria-hidden style={padTop > 0 ? { height: padTop, flex: "none" } : undefined} />
      {virtualItems.map((vi) => {
        const item = items[vi.index];
        if (item === undefined) return null;
        return (
          <Row
            key={item.itemId}
            item={item}
            tag={tagOf(item)}
            unused={item.shadowedBy !== undefined}
            current={item.itemId === open}
            onOpen={onOpen}
            rowRef={virtualizer.measureElement}
            index={vi.index}
          />
        );
      })}
      {padBottom > 0 ? <div aria-hidden style={{ height: padBottom, flex: "none" }} /> : null}
    </>
  );
}

const Row = memo(function Row({
  item,
  tag,
  unused,
  current,
  onOpen,
  rowRef,
  index,
}: {
  item: VaultItemSummary;
  tag: string | undefined;
  unused: boolean;
  current: boolean;
  onOpen: (id: string) => void;
  rowRef?: Ref<HTMLDivElement>;
  index?: number;
}) {
  return (
    <SettingsListRow
      ref={rowRef}
      name={item.kind === "env" ? <span className={v.mono}>{titleOf(item)}</span> : titleOf(item)}
      label={titleOf(item)}
      icon={KIND_ICON[kindOf(item)]}
      meta={tag}
      {...(current ? { state: { word: "open", tone: "quiet" as const } } : {})}
      open={{ onClick: () => onOpen(item.itemId) }}
      data={index === undefined ? { "data-vault-row": item.itemId } : { "data-vault-row": item.itemId, "data-index": String(index) }}
    >
      <Text size="sm" tone="quiet">
        {[rowLine(item) || "Empty", hasReach(item) ? reachWords(reachOf(item)) : undefined, unused ? "Not used here" : undefined].filter(Boolean).join(" · ")}
      </Text>
    </SettingsListRow>
  );
});

/**
 * The plus menu: each kind the page takes; a pasted .env on a project's, an import from 1Password on the team's. With
 * `label`, the same menu under a labelled button (an empty list's own add).
 */
function AddMenu({ whose, live, onPick, label }: { whose: Whose; live: boolean; onPick: (a: Adding) => void; label?: string }) {
  return (
    <Menu>
      <MenuTrigger asChild disabled={!live}>
        {label === undefined ? (
          <AddButton label={live ? "Add to the vault" : "Add to the vault (connect to the workspace first)"} disabled={!live} />
        ) : (
          <Button icon={<Plus size={16} aria-hidden />} disabled={!live}>
            {label}
          </Button>
        )}
      </MenuTrigger>
      <MenuContent align="end">
        {pageKinds(whose).map((k) => (
          <MenuItem key={k} icon={KIND_ICON[k]} onSelect={() => onPick({ kind: "item", item: k })}>
            {kindWords(k).one}
          </MenuItem>
        ))}
        <MenuSeparator />
        {whose.kind === "project" ? (
          <MenuItem onSelect={() => onPick({ kind: "paste" })}>Paste .env…</MenuItem>
        ) : (
          <MenuItem onSelect={() => onPick({ kind: "import" })}>Import from 1Password…</MenuItem>
        )}
      </MenuContent>
    </Menu>
  );
}

/**
 * The person's own items from before the team vault that they never shared, on a hub with several people: nothing
 * uses them until they move one to the team vault (a variable, to a project they pick) or delete it.
 */
function SetAsidePart({ items }: { items: readonly VaultItemSummary[] }) {
  const move = useMoveSetAside();
  const refetch = useRefetch();
  const [picking, setPicking] = useState<VaultItemSummary | null>(null);
  const [deleting, setDeleting] = useState<VaultItemSummary | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const toTeam = (item: VaultItemSummary) => {
    setProblem(null);
    move({ itemId: item.itemId }).then(
      () => {
        refetch([...VAULT_READS]);
        toast({ title: `Moved ${titleOf(item)} to the workspace vault` });
      },
      (e: unknown) => setProblem(vaultError(e)),
    );
  };
  return (
    <SettingsSection title="Set aside" hint="Items you saved before the workspace had a vault. Nothing uses them until you move them into it." data={{ "data-vault-set-aside": "" }}>
      <SettingsList label="Set aside">
        {shownItems(items, "all", "").map((item) => (
          <SettingsListRow
            key={item.itemId}
            name={item.kind === "env" ? <span className={v.mono}>{titleOf(item)}</span> : titleOf(item)}
            label={titleOf(item)}
            icon={KIND_ICON[kindOf(item)]}
            data={{ "data-vault-row": item.itemId }}
            controls={
              <>
                {item.kind === "env" ? (
                  <Button size="sm" variant="secondary" onClick={() => setPicking(item)}>
                    Add to a bot…
                  </Button>
                ) : (
                  <Button size="sm" variant="secondary" onClick={() => toTeam(item)}>
                    Move to workspace vault
                  </Button>
                )}
                <RowMenu label={titleOf(item)} items={[{ label: "Delete", onSelect: () => setDeleting(item), danger: true }]} />
              </>
            }
          >
            <Text size="sm" tone="quiet">
              {rowLine(item) || "Empty"}
            </Text>
          </SettingsListRow>
        ))}
      </SettingsList>
      {problem === null ? null : <Notice tone="danger">{problem}</Notice>}
      {picking === null ? null : <ToProjectDialog item={picking} onClose={() => setPicking(null)} />}
      {deleting === null ? null : <DeleteDialog item={deleting} onClose={() => setDeleting(null)} onDeleted={() => setDeleting(null)} />}
    </SettingsSection>
  );
}

/** A set-aside variable made a project's, with the project picked here. */
function ToProjectDialog({ item, onClose }: { item: VaultItemSummary; onClose: () => void }) {
  const projects = useProjects();
  const move = useMoveSetAside();
  const refetch = useRefetch();
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const target = projects?.find((p) => `${p.machineId}/${p.projectId}` === picked);
  const save = () => {
    if (target === undefined) return;
    setBusy(true);
    setProblem(null);
    move({ itemId: item.itemId, machineId: target.machineId, projectId: target.projectId }).then(
      () => {
        refetch([...VAULT_READS]);
        toast({ title: `Added ${titleOf(item)} to ${target.title}`, description: "Its agents get it from their next start." });
        onClose();
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(vaultError(e));
      },
    );
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => (o ? undefined : onClose())}
      title={`Add ${titleOf(item)} to a bot`}
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={busy || target === undefined} onClick={save}>
            {busy ? "Adding…" : "Add"}
          </Button>
        </>
      }
    >
      {projects === undefined ? (
        <Text size="sm" tone="quiet">
          Loading the bots…
        </Text>
      ) : projects.length === 0 ? (
        <Text size="sm" tone="quiet">
          No bots yet.
        </Text>
      ) : (
        <Select
          aria-label="Bot"
          placeholder="Pick a bot"
          value={picked}
          options={projects.map((p) => ({ value: `${p.machineId}/${p.projectId}`, label: p.title }))}
          onValueChange={setPicked}
        />
      )}
      {problem === null ? null : (
        <div role="alert">
          <Text size="sm" tone="danger">
            {problem}
          </Text>
        </div>
      )}
    </Dialog>
  );
}

/** A vault that can't be used now, said at the top: locked after a restart, or its key missing. */
function StatusNote({ status, whose }: { status: VaultStatusOutput; whose: Whose }) {
  const administers = useAdministers();
  const [unlocking, setUnlocking] = useState(false);
  if (status.keyMissing) {
    return (
      <div role="alert">
        <SettingsSection>
          <SettingsRow
            title="The vault's key is missing"
            lineTone="danger"
            line="No item can be filled or shown. An owner restores it on the workspace with fleetd vault restore-key and the recovery code."
          />
        </SettingsSection>
      </div>
    );
  }
  if (!status.locked) return null;
  return (
    <div role="alert">
      <SettingsSection>
        <SettingsRow
          title="The vault is locked"
          lineTone="warning"
          line={
            administers
              ? "The workspace restarted, so agents can't fill in anything until you unlock the vault. Variables agents already have keep working."
              : "The workspace restarted, so agents can't fill in anything until an owner or admin unlocks the vault."
          }
          control={
            administers && whose.kind !== "project" ? (
              <Button size="sm" variant="secondary" onClick={() => setUnlocking(true)}>
                Unlock…
              </Button>
            ) : undefined
          }
        />
      </SettingsSection>
      {unlocking ? <UnlockDialog onClose={() => setUnlocking(false)} /> : null}
    </div>
  );
}

/** The passphrase, which main seals to the hub's own key on its way. */
function UnlockDialog({ onClose }: { onClose: () => void }) {
  const { hub } = useDataLayer();
  const refetch = useRefetch();
  const [pass, setPass] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const unlock = () => {
    setBusy(true);
    setProblem(null);
    void window.fleetd.vault.unlock(hub, { passphrase: pass }).then((out) => {
      setBusy(false);
      if (!out.ok) return setProblem(vaultErrorWords(out.error) ?? out.error.message);
      setPass("");
      refetch([...VAULT_READS]);
      toast({ title: "The vault is unlocked", tone: "success" });
      onClose();
    });
  };
  return (
    <Dialog
      open
      onOpenChange={(o) => (o ? undefined : onClose())}
      title="Unlock the vault"
      description="The passphrase you set with fleetd vault key --store passphrase. It's encrypted on its way to the workspace."
      footer={
        <>
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button variant="primary" disabled={pass === "" || busy} onClick={unlock}>
            {busy ? "Unlocking…" : "Unlock"}
          </Button>
        </>
      }
    >
      <Field label="Passphrase" error={problem ?? undefined}>
        <Input type="password" autoFocus value={pass} onChange={(e) => setPass(e.target.value)} onKeyDown={(e) => (e.key === "Enter" && pass !== "" ? unlock() : undefined)} />
      </Field>
    </Dialog>
  );
}

const KEY_WHERE: Readonly<Record<string, string>> = {
  file: "a file on the workspace, outside its database",
  keyring: "the workspace's keychain",
  passphrase: "a passphrase, typed after each restart",
};

/** The foot of Settings › Vault, for admins: where the root key is, the recovery code, Rotate, and how moving the variables in goes. */
function KeyPart({ status }: { status: VaultStatusOutput }) {
  const call = useHubCall();
  const refetch = useRefetch();
  const [rotating, setRotating] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const waiting = status.migration.machines.filter((m) => m.waiting > 0);
  const rotate = () => {
    setBusy(true);
    setProblem(null);
    call("vault_rotate", {}).then(
      (out) => {
        setBusy(false);
        setRotating(false);
        refetch([...VAULT_READS]);
        toast({ title: "The vault key is rotated", description: `${String(out.rewrapped)} ${out.rewrapped === 1 ? "item" : "items"} now encrypted with the new key.`, tone: "success" });
      },
      (e: unknown) => {
        setBusy(false);
        setProblem(vaultError(e));
      },
    );
  };
  return (
    <SettingsSection title="Vault key">
      <SettingsRow title="Kept in" line={`${KEY_WHERE[status.keyMode] ?? status.keyMode}${status.keyId === undefined ? "" : ` (${status.keyId})`}.`} />
      <SettingsRow
        title="Recovery code"
        lineTone={status.recoverySaved ? "quiet" : "warning"}
        line={
          status.recoverySaved ? (
            "Saved."
          ) : (
            <>
              {"Not saved yet: run "}
              <InlineCode>fleetd vault recovery-code</InlineCode>
              {" on the workspace and keep it somewhere safe. Without the key or the code, every card and login is lost."}
            </>
          )
        }
      />
      {waiting.length === 0 ? null : (
        <SettingsRow
          title="Still moving in"
          hint="Items stored on a machine before the vault existed, still moving into it. They keep working where they are until then."
          line={`${waiting.map((m) => `${String(m.waiting)} on ${m.machineId}${m.waitingFor === undefined ? "" : ` (${m.waitingFor})`}`).join(", ")}.`}
        />
      )}
      <SettingsRow
        title="Rotate the key"
        hint="Encrypts every item again with a new key. Do it after an admin leaves, or if the key file may have been copied."
        line={status.locked ? "Unlock the vault to rotate its key." : status.keyMissing ? "Restore the key to rotate it." : null}
        control={
          <Button size="sm" variant="secondary" disabled={status.locked || status.keyMissing} onClick={() => setRotating(true)}>
            Rotate…
          </Button>
        }
      />
      {rotating ? (
        <Dialog
          open
          onOpenChange={(o) => (o ? undefined : setRotating(false))}
          title="Rotate the vault key?"
          description="Every item is encrypted again with a new key, and the old key is deleted. Do this after an admin leaves, or if the key file may have been copied. It doesn't undo a leak: change those secrets where they come from."
          footer={
            <>
              <Button variant="secondary" onClick={() => setRotating(false)}>
                Cancel
              </Button>
              <Button variant="primary" disabled={busy} onClick={rotate}>
                {busy ? "Rotating…" : "Rotate"}
              </Button>
            </>
          }
        >
          {problem === null ? null : (
            <Text size="sm" tone="danger">
              {problem}
            </Text>
          )}
        </Dialog>
      ) : null}
    </SettingsSection>
  );
}

/** Settings › Vault: the team's logins, cards and addresses. */
export const TeamVault = () => <VaultPage whose={{ kind: "team" }} />;

/** A project's Vault tab, of the project its pages show. */
export function ProjectVault({ project }: { project: string | null }) {
  const slash = project?.indexOf("/") ?? -1;
  if (project === null || slash < 0) {
    return (
      <div className={s.scroll} data-screen="settings.project-vault">
        <div className={s.column}>
          <PageHead title="Vault" />
          <Text tone="quiet">No bot yet.</Text>
          <Button size="sm" onClick={() => navigate({ id: "projects.add" })}>
            New bot
          </Button>
        </div>
      </div>
    );
  }
  return <VaultPage key={project} whose={{ kind: "project", machineId: project.slice(0, slash), projectId: project.slice(slash + 1) }} />;
}

/** Why a bot doesn't get a variable its page lists: the item of the same name that wins there, in words. */
function notUsedLine(item: VaultItemSummary, listed: readonly VaultItemSummary[], fromName: (i: VaultItemSummary) => string | undefined): string | undefined {
  if (item.shadowedBy === undefined) return undefined;
  const won = listed.find((i) => i.itemId === item.shadowedBy);
  if (won === undefined) return "Not used here: another variable of this name wins.";
  const who = fromName(won);
  return who === undefined ? "Not used here: this bot's own variable of this name wins." : `Not used here: ${who}'s, shared earlier, wins.`;
}
