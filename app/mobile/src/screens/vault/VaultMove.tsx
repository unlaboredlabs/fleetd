// Add to a Project, a sheet from a set-aside variable in Settings › Vault: the hub's projects, one ticked, and Add, the
// sheet's ✓, which makes the variable that project's (vault_move). The hub refuses a project that has one of that name,
// and the sheet says so.
import { memo, useCallback, useLayoutEffect, useMemo, useState } from "react";
import { FlatList, Text, View, type ListRenderItemInfo } from "react-native";
import { useHubSelect, useSession } from "../../hubContext";
import { refOf } from "../../store";
import { space, type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { groupRowStyle, listStyles } from "../../ui/List";
import { EmptyState } from "../../ui/States";
import { CheckRow, errorWords, Problem, sheetOptions } from "../manage/parts";
import { moveItem, vaultErrorWords, vaultHub } from "./api";
import { moveTargets, titleOf } from "./model";
import { useVaultNav, useVaultRoute } from "./parts";

type MoveTarget = { readonly key: string; readonly title: string };

export function VaultMove() {
  const t = useTheme();
  const navigation = useVaultNav();
  const { item } = useVaultRoute<"VaultMove">().params;
  const session = useSession();
  const projectsMap = useHubSelect((s) => s.projects);
  const [picked, setPicked] = useState<string | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | undefined>(undefined);
  const projects = useMemo(() => moveTargets(projectsMap), [projectsMap]);

  const run = async () => {
    if (busy || picked === undefined) return;
    setBusy(true);
    setProblem(undefined);
    const r = await moveItem(vaultHub(session), item.itemId, refOf(picked));
    setBusy(false);
    if (!r.ok) {
      haptics.warning();
      return setProblem(`Not added: ${vaultErrorWords(r.error) ?? errorWords(r.error)}`);
    }
    haptics.success();
    navigation.goBack();
  };

  useLayoutEffect(() => {
    navigation.setOptions({
      title: titleOf(item),
      ...sheetOptions(t, () => navigation.goBack(), { label: "Add", enabled: picked !== undefined, busy, onPress: () => void run() }, !busy),
    });
    // `run` reads `picked`.
  }, [navigation, t, picked, busy, item]);

  const onPick = useCallback((k: string) => {
    haptics.select();
    setPicked(k);
  }, []);

  const renderItem = useCallback(
    ({ item: p, index }: ListRenderItemInfo<MoveTarget>) => (
      <View style={groupRowStyle(index, projects.length, t.cell)}>
        <MoveRow target={p} checked={picked === p.key} disabled={busy} onPick={onPick} />
      </View>
    ),
    [projects.length, t.cell, picked, busy, onPick],
  );

  return (
    <FlatList<MoveTarget>
      style={{ backgroundColor: t.grouped }}
      data={projects}
      keyExtractor={targetKey}
      initialNumToRender={16}
      maxToRenderPerBatch={12}
      windowSize={5}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      ListHeaderComponent={
        projects.length === 0 ? (
          <EmptyState icon="folder" title="No Bots" body="Add a bot first, then add the variable to it." />
        ) : (
          <Text style={[type.headline, listStyles.sectionHeader, { color: t.label }]} accessibilityRole="header">
            Add to
          </Text>
        )
      }
      ListFooterComponent={
        <>
          {projects.length === 0 ? null : <Text style={[type.footnote, listStyles.sectionFooter, { color: t.secondary }]}>Its agents get it when they start.</Text>}
          <Problem text={problem} />
        </>
      }
      renderItem={renderItem}
    />
  );
}

const targetKey = (p: MoveTarget): string => p.key;

const MoveRow = memo(function MoveRow({
  target,
  checked,
  disabled,
  onPick,
}: {
  target: MoveTarget;
  checked: boolean;
  disabled: boolean;
  onPick: (key: string) => void;
}) {
  return <CheckRow title={target.title} checked={checked} disabled={disabled} onPress={() => onPick(target.key)} />;
});
