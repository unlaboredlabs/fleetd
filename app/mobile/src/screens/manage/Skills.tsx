// A project's skills, pushed from its screen: the ones it saved itself first, then the installed ones, each a row with its
// name, its description and who changed it last or when it was last used; an off one dimmed. Tapping one opens its
// view (Skill.tsx). The list reads again on skills.changed, so a skill its lead saves shows up while it is open.
import { useFocusEffect } from "@react-navigation/native";
import { memo, useCallback, useEffect, useMemo, useRef } from "react";
import { ActivityIndicator, Pressable, RefreshControl, SectionList, StyleSheet, Text, View, type SectionListData, type SectionListRenderItemInfo } from "react-native";
import type { ProjectRef } from "../../desktop";
import { shallowEqual, useHubSelect, useSession, type ChatInfoProps } from "../../hubContext";
import type { Session } from "../../session";
import { shape, space, type, useTheme } from "../../theme";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { groupRowStyle, listStyles } from "../../ui/List";
import { EmptyState } from "../../ui/States";
import { useNow } from "../time";
import { errorWords, Note, Problem, Symbol, useRead } from "./parts";
import { invalidateSkills, listSkills, peekSkills, skillsUnavailable, touchesSkills } from "./skillsApi";
import { isOff, kindOf, rowLine, skillGroups, skillKey, type Kind, type Skill } from "./skillsModel";

interface SkillSection {
  readonly key: string;
  readonly header: string;
  readonly footer?: string | undefined;
  readonly data: readonly Skill[];
}

export function Skills({ navigation, route }: ChatInfoProps<"Skills">) {
  const t = useTheme();
  const now = useNow();
  const session = useSession();
  const key = route.params.key;
  const slice = useHubSelect((s) => ({ p: s.projects?.[key], meName: s.meName }), shallowEqual);
  const p = slice?.p;
  const meName = slice?.meName;
  const list = useRead(
    () => (p === undefined ? Promise.resolve(undefined) : listSkills(session, p)),
    [session, p?.machineId, p?.projectId],
    () => (p === undefined ? undefined : peekSkills(session, p)),
  );
  useSkillsChanged(session, p, list.reload);
  const r = list.value;
  const unavailable = p === undefined || r?.ok !== true ? undefined : skillsUnavailable(session, p);

  const refresh = useCallback(() => {
    if (p !== undefined) invalidateSkills(session, p);
    list.reload();
  }, [session, p, list.reload]);

  const openSkill = useCallback(
    (s: Skill) => {
      haptics.tap();
      navigation.navigate("Skill", { key, origin: s.origin, name: s.name });
    },
    [navigation, key],
  );

  const sections = useMemo<readonly SkillSection[]>(() => {
    if (p === undefined || r?.ok !== true) return [];
    return skillGroups(r.value, p.title).map((g) => ({
      key: g.kind,
      header: g.header,
      ...(g.kind === "own" ? { footer: `${p.title} saves these itself and improves them as it uses them. Every change is kept.` } : {}),
      data: g.rows,
    }));
  }, [r, p?.title]);

  const renderSectionHeader = useCallback(
    ({ section }: { section: SectionListData<Skill, SkillSection> }) => (
      <Text style={[type.headline, listStyles.sectionHeader, { color: t.label }]} accessibilityRole="header">
        {section.header}
      </Text>
    ),
    [t.label],
  );

  const renderSectionFooter = useCallback(
    ({ section }: { section: SectionListData<Skill, SkillSection> }) =>
      section.footer === undefined ? null : <Text style={[type.footnote, listStyles.sectionFooter, { color: t.secondary }]}>{section.footer}</Text>,
    [t.secondary],
  );

  const renderItem = useCallback(
    ({ item, index, section }: SectionListRenderItemInfo<Skill, SkillSection>) => (
      <View style={groupRowStyle(index, section.data.length, t.cell)}>
        <SkillRow skill={item} line={rowLine(item, now, meName)} onOpen={openSkill} />
      </View>
    ),
    [t.cell, now, meName, openSkill],
  );

  if (p === undefined) return <EmptyState icon="folder" title="Not Here" body="The workspace doesn't list it any more." />;
  return (
    <SectionList<Skill, SkillSection>
      style={{ backgroundColor: t.grouped }}
      sections={sections}
      keyExtractor={skillKey}
      stickySectionHeadersEnabled={false}
      initialNumToRender={16}
      maxToRenderPerBatch={10}
      windowSize={5}
      contentInsetAdjustmentBehavior="automatic"
      contentContainerStyle={{ paddingBottom: space.xxl }}
      refreshControl={<RefreshControl refreshing={false} onRefresh={refresh} tintColor={t.secondary} />}
      ListHeaderComponent={
        r === undefined ? (
          <ActivityIndicator style={styles.loading} color={t.secondary} />
        ) : !r.ok ? (
          <Problem text={`Couldn't read its skills: ${errorWords(r.error)}`} />
        ) : unavailable !== undefined ? (
          <View style={styles.unavailable}>
            <Note>{unavailable}</Note>
          </View>
        ) : sections.length === 0 ? (
          <EmptyState icon="sparkles" title="No Skills Yet" body={`When ${p.title} works out a task it will do again, it saves the steps as a skill. They show here, for you to read and change.`} />
        ) : undefined
      }
      renderSectionHeader={renderSectionHeader}
      renderSectionFooter={renderSectionFooter}
      renderItem={renderItem}
    />
  );
}

/** Reads again on a skills.changed for this project, and on coming back to the screen (the first focus is the mount's read). */
export const useSkillsChanged = (session: Session, p: ProjectRef | undefined, reload: () => void): void => {
  const machineId = p?.machineId;
  const projectId = p?.projectId;
  useEffect(() => {
    if (machineId === undefined || projectId === undefined) return;
    const ref = { machineId, projectId };
    return session.onEvent((event) => {
      if (touchesSkills(event, ref)) {
        invalidateSkills(session, ref);
        reload();
      }
    });
  }, [session, machineId, projectId, reload]);
  const shown = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (shown.current) reload();
      shown.current = true;
    }, [reload]),
  );
};

/** A skill's tile, a list row's soft neutral one: sparkles for its own, a box for an installed one, a folder for its
 * folder's. */
export function SkillTile({ kind, size = 29 }: { kind: Kind; size?: number }) {
  const t = useTheme();
  const glyph = size * 0.58;
  return (
    <View style={[styles.tile, { width: size, height: size, borderRadius: size * 0.24, backgroundColor: t.fillQuiet }]}>
      {kind === "own" ? (
        <Icon name="sparkles" size={glyph} color={t.label} weight="medium" />
      ) : kind === "installed" ? (
        <Symbol ios="shippingbox.fill" android="inventory_2" size={glyph} color={t.label} weight="medium" />
      ) : (
        <Icon name="folder" size={glyph} color={t.label} weight="medium" />
      )}
    </View>
  );
}

const SkillRow = memo(function SkillRow({ skill: s, line, onOpen }: { skill: Skill; line: string | undefined; onOpen: (skill: Skill) => void }) {
  const t = useTheme();
  const off = isOff(s);
  const label = [s.name, s.description, off ? "Off" : undefined, line].filter((x) => x !== undefined && x !== "").join(", ");
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} onPress={() => onOpen(s)}>
      {({ pressed }) => (
        <View style={[styles.row, pressed && { backgroundColor: t.fillQuiet }]}>
          <View style={off && styles.dim}>
            <SkillTile kind={kindOf(s)} />
          </View>
          <View style={[styles.grow, off && styles.dim]}>
            <Text style={[type.body, { color: t.label }]} numberOfLines={1}>
              {s.name}
            </Text>
            {s.description === "" ? null : (
              <Text style={[type.subhead, { color: t.secondary }]} numberOfLines={1}>
                {s.description}
              </Text>
            )}
            {line === undefined ? null : (
              <Text style={[type.footnote, styles.meta, { color: t.tertiary }]} numberOfLines={1}>
                {line}
              </Text>
            )}
          </View>
          {off ? <Text style={[type.subhead, { color: t.secondary }]}>Off</Text> : null}
          <Icon name="chevron" size={14} color={t.tertiary} weight="semibold" />
        </View>
      )}
    </Pressable>
  );
});

const styles = StyleSheet.create({
  unavailable: { paddingBottom: space.sm },
  loading: { marginTop: 64 },
  row: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: shape.row, paddingHorizontal: space.lg, paddingVertical: 10 },
  tile: { alignItems: "center", justifyContent: "center" },
  grow: { flex: 1, gap: 1 },
  meta: { marginTop: 2 },
  dim: { opacity: 0.45 },
});
