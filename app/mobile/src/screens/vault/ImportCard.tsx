// A lead's proposal to bring items from the person's 1Password into the vault, as a card in its chat (a system
// message's `vaultImport`, vault-design §6), laid out as every card that asks is (AskSheet.tsx): why it asks, each item
// with its site, ticked, a tap unticking it, and Import and Dismiss. They go where the proposal says: logins, cards and
// addresses to the team vault, variables to the project or the order. Import is the one confirm the vault has: the
// items are read on a machine holding the person's token and sealed to the hub there, so no value reaches the phone,
// the chat or the lead. Answered while its chat is open, how it went stands where the answers were; later one quiet
// line says so.
import { useState } from "react";
import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { useSession } from "../../hubContext";
import { space, type, useTheme } from "../../theme";
import type { Pictured } from "../../ui/Avatar";
import { Button } from "../../ui/Button";
import { Exact } from "../../ui/Exact";
import { haptics } from "../../ui/haptics";
import { Icon } from "../../ui/Icon";
import { PRESSED_OPACITY } from "../../ui/motion";
import { Answers, AskHead, AskSheet, Fact, Said, styles as ask } from "../AskSheet";
import { errorWords } from "../manage/parts";
import { dismissImport, importItems, vaultErrorWords, vaultHub } from "./api";
import { importOutcome, KIND_WORDS, knownKind } from "./model";
import type { VaultImportCard } from "./types";

/** An answered proposal in a chat opened after. */
export function ImportOutcomeLine({ card }: { card: VaultImportCard }) {
  const t = useTheme();
  const outcome = importOutcome(card);
  return (
    <View style={styles.outcome} accessible accessibilityLabel={outcome}>
      <Text style={[type.footnote, styles.outcomeText, { color: t.quiet }]}>{outcome}</Text>
    </View>
  );
}

export function ImportCard({ card, who, picture, at }: { card: VaultImportCard; who: string; picture?: Pictured | undefined; at: string }) {
  const t = useTheme();
  const session = useSession();
  const [unticked, setUnticked] = useState<ReadonlySet<string>>(new Set());
  const [busy, setBusy] = useState<"import" | "dismiss" | null>(null);
  // The hub's answer arrives as the message's new state; until then the card says what was asked.
  const [answered, setAnswered] = useState<string | undefined>(undefined);
  const outcome = importOutcome(card) ?? answered;

  // An item of a kind this app doesn't know is still imported.
  const ticked = card.items.filter((i) => !unticked.has(i.ref));
  const toggle = (ref: string) => {
    haptics.select();
    setUnticked((u) => {
      const next = new Set(u);
      if (next.has(ref)) next.delete(ref);
      else next.add(ref);
      return next;
    });
  };
  const run = async (what: "import" | "dismiss") => {
    haptics.tap();
    setBusy(what);
    const hub = vaultHub(session);
    const r = what === "dismiss" ? await dismissImport(hub, card.proposalId) : await importItems(hub, { proposalId: card.proposalId, refs: ticked.map((i) => i.ref) });
    setBusy(null);
    if (!r.ok) {
      haptics.warning();
      Alert.alert(what === "dismiss" ? "It wasn't dismissed" : "Nothing was imported", vaultErrorWords(r.error) ?? errorWords(r.error));
      return;
    }
    if (what === "dismiss") {
      haptics.firm();
      return setAnswered("Not imported");
    }
    const got = r.value as { items: readonly unknown[]; errors: ReadonlyArray<{ ref: string; message: string }> };
    setAnswered(importOutcome({ state: "imported", imported: got.items.length }));
    if (got.errors.length === 0) return haptics.success();
    haptics.warning();
    Alert.alert("Some items weren't imported", got.errors.map((e) => `${card.items.find((i) => i.ref === e.ref)?.title ?? e.ref}: ${e.message}`).join("\n"));
  };

  return (
    <View style={ask.ask}>
      <AskHead who={who} picture={picture} at={at}>
        {`wants to bring ${card.items.length === 1 ? "an item" : `${String(card.items.length)} items`} from 1Password`}
      </AskHead>
      <AskSheet sign={card.scope === "project" || card.scope === "order" ? "variables" : "vault"} quiet={outcome !== undefined}>
        {card.why.trim() === "" ? null : <Said text={card.why} />}
        <View>
          {card.items.map((i) => {
            const on = !unticked.has(i.ref);
            const line = [knownKind(i.kind) ? KIND_WORDS[i.kind].one : undefined, i.site].filter((x) => x !== undefined && x !== "").join(", ");
            const off = busy !== null || outcome !== undefined;
            return (
              <Pressable
                key={i.ref}
                accessibilityRole="checkbox"
                accessibilityState={{ checked: on, disabled: off }}
                accessibilityLabel={`${i.title}, ${line}`}
                disabled={off}
                onPress={() => toggle(i.ref)}
                style={({ pressed }) => [styles.item, pressed && styles.pressed]}
              >
                <Icon name={on ? "check" : "unchecked"} size={20} color={on && outcome === undefined ? t.accent : t.tertiary} />
                <View style={styles.grow}>
                  <Text style={[type.callout, { color: outcome === undefined ? t.label : t.secondary }]}>
                    <Exact text={i.title} />
                  </Text>
                  {line === "" ? null : (
                    <Text style={[type.footnote, { color: t.secondary }]}>
                      <Exact text={line} />
                    </Text>
                  )}
                </View>
              </Pressable>
            );
          })}
        </View>
        <Fact>Never seen by the bot</Fact>
      </AskSheet>
      <Answers said={outcome}>
        <Button label="Dismiss" kind="tinted" size="large" grow disabled={busy !== null} busy={busy === "dismiss"} onPress={() => void run("dismiss")} />
        <Button label={ticked.length === card.items.length ? "Import" : `Import ${String(ticked.length)}`} size="large" grow disabled={ticked.length === 0 || busy !== null} busy={busy === "import"} onPress={() => void run("import")} />
      </Answers>
    </View>
  );
}

const styles = StyleSheet.create({
  grow: { flex: 1 },
  pressed: { opacity: PRESSED_OPACITY },
  item: { flexDirection: "row", alignItems: "center", gap: space.md, minHeight: 44, paddingVertical: 4 },
  outcome: { alignItems: "center", marginVertical: space.sm, paddingHorizontal: space.xl },
  outcomeText: { flexShrink: 1 },
});
