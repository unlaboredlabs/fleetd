import { useRef, useState } from "react";
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { repoText, type PrGetOutput, type ReviewAssignment, type ReviewSlot } from "../../desktop";
import { useSession } from "../../hubContext";
import { shape, space, TOUCH, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { ListRow, ListSection } from "../../ui/List";
import { SheetRoom } from "../../ui/StripRoom";
import { errorWords, Symbol } from "../manage/parts";
import { amendment, assignmentOf, available, changeProblem, MAX_REVIEWERS, reviewerEffort, reviewerName, sameOffer } from "./reviewers";

export function ReviewerChange({ got, live, refreshing, reload }: { got: PrGetOutput; live: boolean; refreshing: boolean; reload: () => void }) {
  const theme = useTheme();
  const session = useSession();
  const current = assignmentOf(got);
  const [opened, setOpened] = useState<ReviewAssignment>();
  const [result, setResult] = useState<{ ok: boolean; message: string }>();
  const [saving, setSaving] = useState(false);
  const sending = useRef(false);
  const stale = !live || refreshing || !opened || !current || !sameOffer(opened, current);

  const confirm = async (slots: ReviewSlot[]) => {
    if (!opened || stale || sending.current) return;
    const input = amendment(got, opened, slots);
    if (!input) return;
    sending.current = true;
    setSaving(true);
    const response = await session.call("review_amend", input);
    sending.current = false;
    setSaving(false);
    setOpened(undefined);
    if (response.ok) haptics.success();
    else haptics.warning();
    setResult({ ok: response.ok, message: response.ok ? "Reviewers changed. A fresh review is required." : errorWords(response.error) });
    reload();
  };

  return (
    <>
      {current && live && !refreshing ? (
        <ListSection plain>
          <ListRow
            title="Change reviewers"
            detail={current.reviewers.map((slot) => [reviewerName(current, slot), reviewerEffort(current, slot)].filter(Boolean).join(" ")).join(", ")}
            onPress={() => {
              setResult(undefined);
              setOpened(current);
            }}
          />
        </ListSection>
      ) : null}
      {result ? <Text style={[type.footnote, styles.notice, { color: result.ok ? theme.secondary : theme.danger }]} accessibilityRole="alert">{result.message}</Text> : null}
      {opened ? (
        <Editor
          assignment={opened}
          change={repoText(got.pr.repo, ` #${got.pr.number}`)}
          stale={stale}
          saving={saving}
          cancel={() => setOpened(undefined)}
          confirm={(slots) => void confirm(slots)}
        />
      ) : null}
    </>
  );
}

function Editor({ assignment, change, stale, saving, cancel, confirm }: {
  assignment: ReviewAssignment;
  change: string;
  stale: boolean;
  saving: boolean;
  cancel: () => void;
  confirm: (slots: ReviewSlot[]) => void;
}) {
  const theme = useTheme();
  const insets = useSafeAreaInsets();
  const [slots, setSlots] = useState(assignment.reviewers);
  const [editing, setEditing] = useState<number>();
  const problem = changeProblem(assignment, slots);
  const back = () => {
    if (saving) return;
    if (editing === undefined || stale) cancel();
    else setEditing(undefined);
  };
  const picking = editing !== undefined && !stale;
  const pick = (slot: ReviewSlot) => {
    if (editing === undefined) return;
    haptics.select();
    const next = slots.slice();
    next[editing] = slot;
    setSlots(next);
    setEditing(undefined);
  };
  const choices = picking ? assignment.models.map((model) => ({ ...model, name: reviewerName(assignment, { model: model.id }) })) : [];
  const title = !picking ? "Change reviewers" : editing === slots.length ? "Add reviewer" : "Edit reviewer";

  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={back}>
      <SheetRoom style={[styles.sheet, { backgroundColor: theme.grouped }]}>
        <View style={styles.bar}>
          <View style={styles.grow}>
            <Text style={[type.title3, { color: theme.label }]} accessibilityRole="header">{title}</Text>
            <Text style={[type.footnote, { color: theme.secondary }]}>{change}</Text>
          </View>
          <Button kind="plain" label={picking ? "Back" : "Cancel"} onPress={back} disabled={saving} />
        </View>
        <ScrollView key={title} contentContainerStyle={{ paddingBottom: insets.bottom + space.xl }}>
          {stale && !saving ? (
            <Text style={[type.body, styles.notice, { color: theme.label }]} accessibilityRole="alert">This review may have changed. Close this sheet and check the latest reviewers.</Text>
          ) : picking ? (
            <ListSection header="Choose a model and effort">
              {choices.map((model) => model.efforts.length === 0 ? (
                <ListRow key={model.id} title={model.name} checked={slots[editing]?.model === model.id} chevron={false}
                  onPress={() => pick({ model: model.id, effort: model.defaultEffort })} />
              ) : (
                <View key={model.id} style={styles.model}>
                  <Text style={[type.headline, { color: theme.label }]}>{model.name}</Text>
                  <View style={styles.efforts}>
                    {model.efforts.map((effort) => {
                      const selected = slots[editing]?.model === model.id && slots[editing]?.effort === effort;
                      return (
                        <Pressable key={effort} accessibilityRole="button" accessibilityLabel={`${model.name}, ${effort}`} accessibilityState={{ selected }}
                          style={styles.target}
                          onPress={() => pick({ model: model.id, effort })}>
                          <Text style={[type.subhead, styles.pill, { backgroundColor: selected ? theme.accentFill : theme.fillQuiet, color: selected ? theme.onAccent : theme.label }]}>{effort}</Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ))}
            </ListSection>
          ) : (
            <>
              <ListSection header="Before">
                {assignment.reviewers.map((slot, index) => (
                  <View key={index} style={[styles.edit, styles.before]}>
                    <Text style={[type.body, styles.grow, { color: theme.label }]}>{reviewerName(assignment, slot)}</Text>
                    <Text style={[type.body, { color: theme.secondary }]}>{reviewerEffort(assignment, slot)}</Text>
                  </View>
                ))}
              </ListSection>
              <ListSection header="After" {...(problem ? { footer: problem } : {})}>
                {slots.map((slot, index) => {
                  const name = reviewerName(assignment, slot);
                  const unavailable = !available(assignment, slot);
                  const effort = reviewerEffort(assignment, slot);
                  const label = `${name}, ${effort ? `${effort}, ` : ""}reviewer ${index + 1}${unavailable ? ", unavailable" : ""}`;
                  return (
                    <View key={index} style={styles.slot}>
                      <Pressable accessibilityRole="button" accessibilityLabel={`Remove ${label}`} disabled={saving} style={styles.target} onPress={() => setSlots(slots.filter((_, position) => position !== index))}>
                        <Symbol ios="minus.circle.fill" android="remove_circle" color={theme.secondary} />
                      </Pressable>
                      <Pressable accessibilityRole="button" accessibilityLabel={`Edit ${label}`} disabled={saving} style={[styles.edit, styles.grow]} onPress={() => setEditing(index)}>
                        <View style={styles.grow}>
                          <Text style={[type.body, { color: theme.label }]}>{name}</Text>
                          {unavailable ? <Text style={[type.footnote, { color: theme.warning }]}>Unavailable</Text> : null}
                        </View>
                        <Text style={[type.body, { color: theme.secondary }]}>{effort}</Text>
                        <Icon name="chevron" size={14} color={theme.tertiary} />
                      </Pressable>
                    </View>
                  );
                })}
                {slots.length < MAX_REVIEWERS && !saving ? <ListRow title="Add reviewer" onPress={() => setEditing(slots.length)} /> : null}
              </ListSection>
              <View style={styles.actions}>
                <Text style={[type.subhead, { color: theme.secondary }]}>A fresh review will be required. Existing findings stay open.</Text>
                <Button label="Confirm change" size="large" onPress={() => confirm(slots)} disabled={problem !== undefined} busy={saving} />
              </View>
            </>
          )}
        </ScrollView>
      </SheetRoom>
    </Modal>
  );
}

const styles = StyleSheet.create({
  notice: { marginHorizontal: space.lg, marginTop: space.sm },
  sheet: { flex: 1 },
  grow: { flex: 1 },
  bar: { flexDirection: "row", alignItems: "center", paddingTop: space.xl, paddingHorizontal: space.lg, gap: space.sm },
  model: { paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.sm },
  efforts: { flexDirection: "row", flexWrap: "wrap", gap: space.xs, marginTop: space.xs },
  target: { minWidth: TOUCH, minHeight: TOUCH, alignItems: "center", justifyContent: "center" },
  pill: { paddingHorizontal: space.md, paddingVertical: 6, borderRadius: shape.pill, overflow: "hidden" },
  slot: { flexDirection: "row", paddingLeft: space.xs, paddingRight: space.lg, alignItems: "center" },
  before: { paddingHorizontal: space.lg },
  edit: { flexDirection: "row", alignItems: "center", gap: space.sm, minHeight: 52, paddingVertical: space.sm },
  actions: { padding: space.lg, gap: space.lg },
});
