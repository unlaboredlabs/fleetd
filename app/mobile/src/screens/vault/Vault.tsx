// The Vault, as iOS's Passwords app lists its own: from Settings, the team's logins, cards and addresses, which every
// project's agents fill; from a project's screen, its variables and its orders'. A section per kind, each row its
// kind's tile, its label and one quiet line ("amazon.com", "Visa ••4242"). The bar's search field narrows the list; its
// + is a menu of the three kinds and Import from 1Password (a project's: a new variable). A row swipes left (or is held)
// to delete, to the trash for 30 days, when the person may (its creator or an admin). Under the team's list, only when
// it has items, the person's own items set aside from before the team vault: each moved where it's used, or deleted.
// The list holds metadata alone: no value is read until an item is opened and revealed (VaultItem.tsx), and the list
// reads again on vault.changed.
import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ActionSheetIOS, ActivityIndicator, Alert, Platform, Pressable, RefreshControl, SectionList, StyleSheet, Text, View, type SectionListData, type SectionListRenderItemInfo } from "react-native";
import { shallowEqual, useHubSelect, useSession } from "../../hubContext";
import { refOf } from "../../store";
import { shape, space, type, useTheme } from "../../theme";
import { searchColors } from "../../ui/searchColors";
import { haptics } from "../../ui/haptics";
import { HoldMenu } from "../../ui/HoldMenu";
import type { MenuItem } from "../../ui/Menu";
import { Icon } from "../../ui/Icon";
import { groupRowStyle, listStyles } from "../../ui/List";
import { EmptyState } from "../../ui/States";
import { SwipeGroup, SwipeRow, useSwipeGroup } from "../../ui/SwipeRow";
import { confirmDestructive, errorWords, Problem, Symbol, useRead } from "../manage/parts";
import { deleteItem, listItems, moveItem, vaultErrorWords, vaultHub, type Whose } from "./api";
import { hasReach, KIND_WORDS, reachOf, reachWords, rowLine, sections, SET_ASIDE_WHY, sharedFrom, TEAM_KINDS, teamVault, titleOf } from "./model";
import { KindTile, useVaultChanged, useVaultNav, useVaultRoute } from "./parts";
import type { VaultItemSummary, VaultKind } from "./types";

interface VaultSection {
  readonly key: string;
  readonly header: string;
  readonly footer?: string | undefined;
  readonly afterMain?: boolean | undefined;
  readonly kind: "shown" | "setAside";
  readonly data: readonly VaultItemSummary[];
}

export function Vault() {
  const t = useTheme();
  const navigation = useVaultNav();
  const key = useVaultRoute<"Vault">().params?.key;
  const session = useSession();
  const slice = useHubSelect(
    (s) => ({
      projectTitle: key === undefined ? undefined : s.projects?.[key]?.title,
      projects: key === undefined ? undefined : s.projects,
      team: teamVault(s.hub),
      live: s.hub.phase === "live",
    }),
    shallowEqual,
  );
  const hub = useMemo(() => vaultHub(session), [session]);
  const { whose, project } = useMemo<{ whose: Whose; project?: ReturnType<typeof refOf> & { title: string } }>(() => {
    if (key === undefined) return { whose: { kind: "team" } };
    const ref = refOf(key);
    return { whose: { kind: "project", project: ref }, project: { ...ref, title: slice?.projectTitle ?? "This bot" } };
  }, [key, slice?.projectTitle]);
  const team = slice?.team ?? false;
  const list = useRead(() => listItems(hub, whose, team), [hub, key, team]);
  useVaultChanged(session, list.reload);
  const [query, setQuery] = useState("");
  const [gone, setGone] = useState<ReadonlySet<string>>(new Set());
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const swipes = useSwipeGroup();
  const live = slice?.live ?? false;
  const projects = slice?.projects;

  const add = (kind: VaultKind) => navigation.navigate("VaultEdit", { kind, ...(key === undefined ? {} : { key }) });
  const importFrom = () => navigation.navigate("VaultImport");

  useLayoutEffect(() => {
    const kinds = TEAM_KINDS.map((k) => ({ kind: k, label: KIND_WORDS[k].one }));
    navigation.setOptions({
      headerSearchBarOptions: {
        placeholder: "Search",
        hideWhenScrolling: false,
        onChangeText: (e) => setQuery(e.nativeEvent.text),
        onCancelButtonPress: () => setQuery(""),
        onFocus: swipes.close,
        ...searchColors(t),
      },
      ...(Platform.OS === "ios"
        ? {
            unstable_headerRightItems: () =>
              !live
                ? []
                : key !== undefined
                  ? [{ type: "button", label: "Add", icon: { type: "sfSymbol", name: "plus" }, accessibilityLabel: "Add a variable", onPress: () => add("env") }]
                  : [
                    {
                      type: "menu",
                      label: "Add",
                      icon: { type: "sfSymbol", name: "plus" },
                      accessibilityLabel: "Add to the Vault",
                      menu: {
                        items: [
                          ...kinds.map((k) => ({ type: "action" as const, label: k.label, icon: { type: "sfSymbol" as const, name: SYMBOL[k.kind] }, onPress: () => add(k.kind) })),
                          { type: "action" as const, label: "Import from 1Password", icon: { type: "sfSymbol" as const, name: "square.and.arrow.down" as const }, onPress: importFrom },
                        ],
                      },
                    },
                  ],
          }
        : {
            headerRight: () =>
              live ? (
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={key === undefined ? "Add to the Vault" : "Add a variable"}
                  hitSlop={12}
                  onPress={() => {
                    haptics.tap();
                    if (key !== undefined) return add("env");
                    Alert.alert("Add to the Vault", undefined, [...kinds.map((k) => ({ text: k.label, onPress: () => add(k.kind) })), { text: "Import from 1Password", onPress: importFrom }, { text: "Cancel", style: "cancel" as const }]);
                  }}
                >
                  <Symbol ios="plus" android="add" size={24} color={t.accent} />
                </Pressable>
              ) : null,
          }),
    });
    // `add` and `importFrom` read only `key` and `navigation`.
  }, [navigation, t.accent, live, key, swipes.close]);

  const setAsideOf = (item: VaultItemSummary) => list.value?.ok === true && list.value.value.setAside.some((i) => i.itemId === item.itemId);
  const remove = (item: VaultItemSummary) =>
    confirmDestructive({
      title: `Delete ${titleOf(item)}?`,
      message: setAsideOf(item) ? TRASH : item.kind === "env" ? `Agents stop getting it from their next start. ${TRASH}` : `Agents can't use it any more. ${TRASH}`,
      button: "Delete",
      onConfirm: () => {
        setGone((g) => new Set(g).add(item.itemId));
        void deleteItem(hub, item.itemId).then((r) => {
          if (r.ok) return haptics.success();
          setGone((g) => {
            const next = new Set(g);
            next.delete(item.itemId);
            return next;
          });
          setProblem(`Couldn't delete ${titleOf(item)}: ${vaultErrorWords(r.error) ?? errorWords(r.error)}`);
        });
      },
    });

  /** A set-aside item moved where it's used: a login, card or address to the team vault; a variable to a project picked. */
  const move = (item: VaultItemSummary) => {
    if (item.kind === "env") return navigation.navigate("VaultMove", { item });
    setGone((g) => new Set(g).add(item.itemId));
    void moveItem(hub, item.itemId).then((r) => {
      if (r.ok) {
        list.reload();
        return haptics.success();
      }
      setGone((g) => {
        const next = new Set(g);
        next.delete(item.itemId);
        return next;
      });
      setProblem(`Couldn't move ${titleOf(item)}: ${vaultErrorWords(r.error) ?? errorWords(r.error)}`);
    });
  };
  const moveWord = (item: VaultItemSummary) => (item.kind === "env" ? "Add to a Bot…" : "Move to Workspace Vault");
  const setAsideActions = (item: VaultItemSummary) => {
    haptics.tap();
    if (Platform.OS === "ios") {
      ActionSheetIOS.showActionSheetWithOptions({ title: titleOf(item), options: [moveWord(item), "Delete", "Cancel"], destructiveButtonIndex: 1, cancelButtonIndex: 2 }, (i) => {
        if (i === 0) move(item);
        if (i === 1) remove(item);
      });
      return;
    }
    Alert.alert(titleOf(item), undefined, [{ text: moveWord(item), onPress: () => move(item) }, { text: "Delete", style: "destructive", onPress: () => remove(item) }, { text: "Cancel", style: "cancel" }]);
  };

  const r = list.value;
  const items = useMemo(() => (r?.ok === true ? r.value.items.filter((i) => !gone.has(i.itemId)) : []), [r, gone]);
  const itemsById = useMemo(() => new Map(items.map((i) => [i.itemId, i])), [items]);
  const setAside = useMemo(() => (r?.ok === true ? r.value.setAside.filter((i) => !gone.has(i.itemId) && i.deletedMs === undefined) : []), [r, gone]);
  const shown = useMemo(() => sections(items, query), [items, query]);

  const actionsRef = useRef({ remove, move, setAsideActions });
  actionsRef.current = { remove, move, setAsideActions };

  const onOpenItem = useCallback(
    (item: VaultItemSummary, notUsed: string | undefined) => {
      haptics.tap();
      navigation.navigate("VaultItem", { itemId: item.itemId, item, ...(key === undefined ? {} : { key }), ...(notUsed === undefined ? {} : { notUsed }) });
    },
    [navigation, key],
  );
  const onEditItem = useCallback(
    (item: VaultItemSummary) => navigation.navigate("VaultEdit", { kind: item.kind, item, ...(key === undefined ? {} : { key }) }),
    [navigation, key],
  );
  const onDeleteItem = useCallback((item: VaultItemSummary) => actionsRef.current.remove(item), []);
  const onMoveItem = useCallback((item: VaultItemSummary) => actionsRef.current.move(item), []);
  const onSetAsidePress = useCallback((item: VaultItemSummary) => actionsRef.current.setAsideActions(item), []);

  const listSections = useMemo<readonly VaultSection[]>(() => {
    const out: VaultSection[] = [];
    if (r?.ok === true && items.length > 0 && shown.length > 0) {
      shown.forEach((s, idx) => {
        out.push({ key: `s:${s.kind}`, header: s.header, kind: "shown", data: s.items, afterMain: idx === shown.length - 1 });
      });
    }
    if (setAside.length > 0) {
      out.push({ key: "setAside", header: "Set Aside", footer: SET_ASIDE_WHY, kind: "setAside", data: setAside });
    }
    return out;
  }, [r, items.length, shown, setAside]);

  const afterMainNode = (
    <>
      <Problem text={problem} />
      {r?.ok === true && items.length > 0 && query === "" ? (
        <Text style={[type.footnote, styles.footer, { color: t.secondary }]}>
          {project === undefined ? "Every bot's agents fill these without seeing them. Every use is logged." : `${project.title}'s agents get these when they start. Every use is logged.`}
        </Text>
      ) : null}
    </>
  );

  const hasShown = r?.ok === true && items.length > 0 && shown.length > 0;
  const headerNode =
    r === undefined ? (
      <ActivityIndicator style={styles.loading} color={t.secondary} />
    ) : !r.ok ? (
      <Problem text={`Couldn't read the vault: ${vaultErrorWords(r.error) ?? errorWords(r.error)}`} />
    ) : items.length === 0 ? (
      <EmptyState
        icon="lock"
        title={project === undefined ? "Workspace Vault" : "No Variables Yet"}
        body={project === undefined ? "Logins, cards and addresses every bot's agents use without seeing them." : `Variables ${project.title}'s agents get when they start.`}
        {...(live ? { action: project === undefined ? { label: "Add Login", onPress: () => add("login") } : { label: "Add Variable", onPress: () => add("env") } } : {})}
      />
    ) : shown.length === 0 ? (
      <EmptyState icon="search" title="No Results" body={`Nothing in the vault matches “${query.trim()}”.`} />
    ) : null;

  const renderSectionHeader = useCallback(
    ({ section }: { section: SectionListData<VaultItemSummary, VaultSection> }) => (
      <Text style={[type.headline, listStyles.sectionHeader, { color: t.label }]} accessibilityRole="header">
        {section.header}
      </Text>
    ),
    [t.label],
  );

  const renderSectionFooter = useCallback(
    ({ section }: { section: SectionListData<VaultItemSummary, VaultSection> }) => (
      <>
        {section.footer === undefined ? null : <Text style={[type.footnote, listStyles.sectionFooter, { color: t.secondary }]}>{section.footer}</Text>}
        {section.afterMain === true ? afterMainNode : null}
      </>
    ),
    [t.secondary, problem, r, items.length, query, project],
  );

  const renderItem = useCallback(
    ({ item, index, section }: SectionListRenderItemInfo<VaultItemSummary, VaultSection>) => {
      const wrap = groupRowStyle(index, section.data.length, t.cell);
      if (section.kind === "setAside") {
        return (
          <View style={wrap}>
            <SetAsideRow item={item} live={live} onPress={onSetAsidePress} onMove={onMoveItem} onDelete={onDeleteItem} />
          </View>
        );
      }
      // Another bot's variable shared with this one: changed in that bot's Vault, not here.
      const from = sharedFrom(key, item);
      const fromName = from === undefined ? undefined : (projects?.[`${from.machineId}/${from.projectId}`]?.title ?? from.projectId);
      const notUsed = notUsedLine(item, itemsById, key);
      const mine = item.canEdit && live && from === undefined;
      const note = [fromName === undefined ? undefined : `From ${fromName}`, notUsed === undefined ? undefined : "Not used here"].filter(Boolean).join(", ");
      return (
        <View style={wrap}>
          <ItemRow item={item} note={note} notUsed={notUsed} mine={mine} onOpen={onOpenItem} onEdit={onEditItem} onDelete={onDeleteItem} />
        </View>
      );
    },
    [t.cell, live, key, projects, itemsById, onSetAsidePress, onMoveItem, onDeleteItem, onOpenItem, onEditItem],
  );

  return (
    <SwipeGroup swipes={swipes}>
      {/* What the whole team signs in to once, every bot's agents use (D592). */}
      <SectionList<VaultItemSummary, VaultSection>
        style={{ backgroundColor: t.grouped }}
        sections={listSections}
        keyExtractor={itemKey}
        stickySectionHeadersEnabled={false}
        initialNumToRender={16}
        maxToRenderPerBatch={10}
        windowSize={5}
        contentInsetAdjustmentBehavior="automatic"
        keyboardDismissMode="on-drag"
        contentContainerStyle={{ paddingBottom: space.xxl }}
        onScrollBeginDrag={swipes.close}
        onTouchStart={swipes.touched}
        refreshControl={<RefreshControl refreshing={false} onRefresh={list.reload} tintColor={t.secondary} />}
        ListHeaderComponent={
          <>
            {headerNode}
            {!hasShown ? afterMainNode : null}
          </>
        }
        renderSectionHeader={renderSectionHeader}
        renderSectionFooter={renderSectionFooter}
        renderItem={renderItem}
      />
    </SwipeGroup>
  );
}

const itemKey = (item: VaultItemSummary): string => item.itemId;

const TRASH = "It stays in the trash for 30 days.";

const SYMBOL: Readonly<Record<VaultKind, "key" | "creditcard" | "house" | "terminal">> = { login: "key", card: "creditcard", address: "house", env: "terminal" };

const moveWordLabel = (item: VaultItemSummary) => (item.kind === "env" ? "Add to a Bot…" : "Move to Workspace Vault");

const SetAsideRow = memo(function SetAsideRow({
  item,
  live,
  onPress,
  onMove,
  onDelete,
}: {
  item: VaultItemSummary;
  live: boolean;
  onPress: (item: VaultItemSummary) => void;
  onMove: (item: VaultItemSummary) => void;
  onDelete: (item: VaultItemSummary) => void;
}) {
  const menu = useMemo<readonly MenuItem[]>(
    () => [
      { label: moveWordLabel(item), icon: item.kind === "env" ? "folder" : "import", onPress: () => onMove(item) },
      { label: "Delete", icon: "trash", destructive: true, onPress: () => onDelete(item) },
    ],
    [item, onMove, onDelete],
  );
  const handlePress = useCallback(() => onPress(item), [onPress, item]);
  const handleDelete = useCallback(() => onDelete(item), [onDelete, item]);
  return <ItemRowFace item={item} onPress={handlePress} menu={menu} {...(live ? { onDelete: handleDelete } : {})} />;
});

const ItemRow = memo(function ItemRow({
  item,
  note,
  notUsed,
  mine,
  onOpen,
  onEdit,
  onDelete,
}: {
  item: VaultItemSummary;
  note: string;
  notUsed: string | undefined;
  mine: boolean;
  onOpen: (item: VaultItemSummary, notUsed: string | undefined) => void;
  onEdit: (item: VaultItemSummary) => void;
  onDelete: (item: VaultItemSummary) => void;
}) {
  const handlePress = useCallback(() => onOpen(item, notUsed), [onOpen, item, notUsed]);
  const handleEdit = useCallback(() => onEdit(item), [onEdit, item]);
  const handleDelete = useCallback(() => onDelete(item), [onDelete, item]);
  return <ItemRowFace item={item} note={note} onPress={handlePress} {...(mine ? { onEdit: handleEdit, onDelete: handleDelete } : {})} />;
});

function ItemRowFace({
  item,
  note,
  onPress,
  onEdit,
  onDelete,
  menu: given,
}: {
  item: VaultItemSummary;
  /** Where it comes from and whether this bot uses it, after its line. */
  note?: string;
  onPress: () => void;
  onEdit?: (() => void) | undefined;
  onDelete?: () => void;
  menu?: readonly MenuItem[];
}) {
  const t = useTheme();
  const title = titleOf(item);
  // Another bot's variable says where it's from in place of its kind, so the line fits.
  // A bot's secret says who gets it: every agent, or only the orders that name it.
  const reach = hasReach(item) ? reachWords(reachOf(item)) : undefined;
  const line = note !== undefined && note !== "" && note.startsWith("From ") ? [note, reach].filter(Boolean).join(", ") : [rowLine(item), reach, note].filter(Boolean).join(", ");
  const face = (
    <View style={styles.row}>
      <KindTile kind={item.kind} />
      <View style={styles.grow}>
        <Text style={[type.body, { color: t.label }]} numberOfLines={1}>
          {title}
        </Text>
        <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={1}>
          {line}
        </Text>
      </View>
      <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" />
    </View>
  );
  const menu = given ?? [...(onEdit === undefined ? [] : [{ label: "Edit", icon: "edit" as const, onPress: onEdit }]), ...(onDelete === undefined ? [] : [{ label: "Delete", icon: "trash" as const, destructive: true, onPress: onDelete }])];
  const label = `${title}, ${line}`;
  const held = (tap: (run: () => void) => () => void) => (
    <HoldMenu items={menu} radius={shape.group} color={t.cell} onPress={tap(onPress)} accessibilityRole="button" accessibilityLabel={label} style={({ pressed }) => (pressed ? { backgroundColor: t.fillQuiet } : null)}>
      {face}
    </HoldMenu>
  );
  if (onDelete === undefined) return held((run) => run);
  return (
    <SwipeRow id={item.itemId} leading={[]} trailing={[{ label: "Delete", icon: "trashFill", color: t.danger, onPress: onDelete }]}>
      {(tap) => held(tap)}
    </SwipeRow>
  );
}

const styles = StyleSheet.create({
  loading: { marginTop: 64 },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: shape.row, paddingHorizontal: space.lg, paddingVertical: 9 },
  grow: { flex: 1, gap: 1 },
  footer: { marginHorizontal: space.lg * 2, marginTop: space.md },
});

/** Why the bot `key` doesn't get a variable its Vault lists: the item of the same name that wins there, in words. */
function notUsedLine(item: VaultItemSummary, listed: ReadonlyMap<string, VaultItemSummary>, key: string | undefined): string | undefined {
  if (item.shadowedBy === undefined) return undefined;
  const won = listed.get(item.shadowedBy);
  return won !== undefined && sharedFrom(key, won) === undefined
    ? "Not used here: this bot's own variable of this name wins."
    : "Not used here: another bot's of this name, shared earlier, wins.";
}
