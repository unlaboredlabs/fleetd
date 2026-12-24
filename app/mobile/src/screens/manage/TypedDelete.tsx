// The delete's confirm, as the desktop's dialog: what is erased, each worktree whose uncommitted changes would be
// lost, a tickbox that deletes its folder too, and Delete enabled only once the project's name is typed.
import { useState } from "react";
import { Modal, Platform, ScrollView, StyleSheet, Switch, Text, View } from "react-native";
import { space, type, useTheme } from "../../theme";
import { Button } from "../../ui/Button";
import { ListRow, ListSection } from "../../ui/List";
import { SheetRoom } from "../../ui/StripRoom";
import { deleteConfirmed, type DeleteWords } from "./model";
import { FieldRow, Symbol } from "./parts";

/**
 * `words` null: closed. On iOS `onDelete` runs once the sheet has gone (onDismiss), so the screens it pops never go
 * in the same commit as the sheet. `folderToo`: its folder is ticked to go too.
 */
export function TypedDelete({ words, name, onCancel, onDelete }: { words: DeleteWords | null; name: string; onCancel: () => void; onDelete: (folderToo: boolean) => void }) {
  const t = useTheme();
  const [typed, setTyped] = useState("");
  const [folderToo, setFolderToo] = useState(false);
  const [confirmed, setConfirmed] = useState(false);
  const ready = deleteConfirmed(typed, name);
  const close = (deleting: boolean) => {
    if (!deleting) {
      setTyped("");
      setFolderToo(false);
      return onCancel();
    }
    // Android's Modal has no onDismiss, and no native-stack sheet to collide with: delete at once there.
    if (Platform.OS !== "ios") return onDelete(folderToo);
    setConfirmed(true);
  };
  return (
    <Modal
      visible={words !== null && !confirmed}
      animationType="slide"
      presentationStyle="formSheet"
      onRequestClose={() => close(false)}
      onDismiss={() => {
        if (confirmed) onDelete(folderToo);
        setConfirmed(false);
        setTyped("");
        setFolderToo(false);
      }}
    >
      {words === null ? null : (
        <SheetRoom style={{ flex: 1, backgroundColor: t.grouped }}>
          <ScrollView contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled" onAccessibilityEscape={() => close(false)}>
            <View style={styles.head}>
              <Symbol ios="exclamationmark.triangle.fill" android="warning" size={40} color={t.danger} />
              <Text style={[type.title3, styles.center, { color: t.label }]}>{words.title}</Text>
              <Text style={[type.subhead, styles.center, { color: t.secondary }]}>{words.message}</Text>
            </View>
            {words.unsaved.length > 0 ? (
              <ListSection header={words.unsaved.length === 1 ? "Uncommitted changes lost in" : "Uncommitted changes lost in these"}>
                {words.unsaved.map((w) => (
                  <ListRow key={w} title={w} />
                ))}
              </ListSection>
            ) : null}
            {words.folder === undefined ? null : (
              <ListSection footer={words.folder.note}>
                <ListRow
                  title={words.folder.label}
                  detail={words.folder.path}
                  accessory={<Switch value={folderToo} onValueChange={setFolderToo} accessibilityLabel={`${words.folder.label}, ${words.folder.path}`} />}
                />
              </ListSection>
            )}
            {/* A footnote, not a header: headers are capitals, and the name is typed as it is. */}
            <ListSection footer={`Type “${name}” to delete it.`}>
              <FieldRow value={typed} onChangeText={setTyped} placeholder={name} autoCapitalize="none" autoFocus accessibilityLabel={`Type ${name} to confirm`} />
            </ListSection>
            <View style={styles.actions}>
              <Button label={words.button} destructive size="large" disabled={!ready} onPress={() => close(true)} />
              <Button label="Cancel" kind="plain" size="large" onPress={() => close(false)} />
            </View>
          </ScrollView>
        </SheetRoom>
      )}
    </Modal>
  );
}

const styles = StyleSheet.create({
  body: { paddingTop: space.xl, paddingBottom: space.xxl },
  head: { alignItems: "center", gap: space.sm, paddingHorizontal: space.xl },
  center: { textAlign: "center" },
  actions: { gap: space.sm, marginHorizontal: space.lg, marginTop: space.xl },
});
