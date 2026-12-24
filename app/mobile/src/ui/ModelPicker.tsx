import { requireNativeView, requireOptionalNativeModule } from "expo";
import { Fragment, useEffect, useRef, useState, type ComponentRef, type ComponentType, type ReactNode } from "react";
import { Platform, Pressable, ScrollView, StyleSheet, Text, View, type NativeSyntheticEvent } from "react-native";
import { useSession } from "../hubContext";
import { modelName } from "../desktop";
import { choices, opensPicker, type Catalog, type Choice, type DraftChip, type Step } from "../modelChips";
import { shape, space, TOUCH, type, useTheme } from "../theme";
import { Glass } from "./Glass";
import { haptics } from "./haptics";
import { Icon } from "./Icon";

type Menu = { start: number; end: number; query: string; step: Step; index: number; catalog?: Catalog };

export const useModelPicker = (replace: (start: number, end: number, next: Extract<Choice["next"], { kind: "insert" }>) => void) => {
  const session = useSession();
  const [menu, setMenu] = useState<Menu | null>(null);
  const start = menu?.start;
  useEffect(() => {
    if (start === undefined) return;
    let active = true;
    void Promise.all([session.call("ai_chip_catalog", {}), session.call("ai_presets_get", {})]).then(([models, presets]) => {
      if (!active) return;
      setMenu((current) => !models.ok || !current ? null : { ...current, catalog: { models: models.output.models, presets: presets.ok ? presets.output.presets : [] } });
    });
    return () => { active = false; };
  }, [session, start]);

  const rows = menu?.catalog ? choices(menu.catalog, menu.step, menu.query) : [];
  const open = rows.length > 0;
  const close = () => setMenu(null);
  useEffect(() => {
    if (menu?.catalog && !open) close();
  }, [menu, open]);
  const edit = (key: string | undefined, text: string, caret: number) => {
    if (opensPicker(key, text, caret)) {
      const { hub } = session.state;
      if (hub.phase === "live" && hub.features?.includes("ai_chips")) {
        setMenu({ start: caret - 1, end: caret, query: "", step: { kind: "model" }, index: 0 });
        return;
      }
    }
    if (!menu) return;
    if (!key || key === "/" || text[menu.start] !== "/" || caret <= menu.start) return close();
    const query = caret < menu.end ? menu.query.slice(0, caret - menu.end) : menu.query + text.slice(menu.end, caret);
    setMenu({ ...menu, end: caret, query, index: 0 });
  };
  const pick = ({ next, query = "" }: Choice) => {
    if (!menu) return;
    haptics.tap();
    if (next.kind !== "insert") return setMenu({ ...menu, step: next, query, index: 0 });
    replace(menu.start, menu.end, next);
    close();
  };
  const press = (key: string) => {
    if (!menu || !open) return;
    if (key === "Escape") return close();
    const move = key === "ArrowUp" ? -1 : key === "ArrowDown" ? 1 : 0;
    if (move) setMenu({ ...menu, index: (menu.index + rows.length + move) % rows.length });
    else if (key === "Tab" || key === "Enter" || key === "\r" || key === "\t") pick(rows[menu.index]!);
  };
  const selection = (caret: number) => {
    if (menu) setMenu((current) => current && caret === current.end ? current : null);
  };
  return { edit, open, close, press, selection, picker: open && menu ? <ModelPicker rows={rows} menu={menu} pick={pick} close={close} /> : null };
};

function ModelPicker({ rows, menu, pick, close }: { rows: Choice[]; menu: Menu; pick: (choice: Choice) => void; close: () => void }) {
  const theme = useTheme();
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const positions = useRef<number[]>([]);
  useEffect(() => {
    const top = positions.current[menu.index] ?? 0;
    scroll.current?.scrollTo({ y: Math.max(0, top - 90), animated: false });
  }, [menu.index, menu.query, menu.step]);
  const { step } = menu;
  return (
    <Glass appear style={[styles.sheet, { borderColor: theme.separator }]}>
      <View style={styles.header}>
        <Text style={[type.footnote, styles.title, { color: theme.secondary }]} accessibilityRole="header" numberOfLines={1}>
          {step.kind === "model" ? rows[0]!.group : `${rows[0]!.group} for ${modelName(step.model, menu.catalog?.models ?? [])}`}
        </Text>
        <Pressable onPress={close} accessibilityRole="button" accessibilityLabel="Dismiss picker" hitSlop={10}>
          <Icon name="close" size={14} weight="semibold" color={theme.secondary} />
        </Pressable>
      </View>
      <ScrollView ref={scroll} style={styles.list} keyboardShouldPersistTaps="handled" scrollsToTop={false}>
        {rows.map((row, index) => (
          <Fragment key={`${row.group}:${index}`}>
            {index > 0 && rows[index - 1]?.group !== row.group ? (
              <Text style={[type.footnote, styles.header, { fontWeight: "600", color: theme.secondary }]} accessibilityRole="header">{row.group}</Text>
            ) : null}
            <Pressable
              accessibilityRole="button"
              accessibilityState={{ selected: menu.index === index }}
              onLayout={(event) => { positions.current[index] = event.nativeEvent.layout.y; }}
              onPress={() => pick(row)}
              style={({ pressed }) => [styles.row, (pressed || menu.index === index) && { backgroundColor: theme.accentSoft }]}
            >
              <Text style={[type.callout, styles.label, { color: theme.label }]} numberOfLines={1}>{row.label}</Text>
              {row.detail && <Text style={[type.footnote, styles.detail, { color: theme.secondary }]} numberOfLines={1}>{row.detail}</Text>}
              {row.next.kind !== "insert" && <Icon name="chevron" size={13} color={theme.secondary} />}
            </Pressable>
          </Fragment>
        ))}
      </ScrollView>
    </Glass>
  );
}

interface InputProps {
  ranges?: readonly DraftChip[];
  picking: boolean;
  accent?: string;
  onPickerKey: (event: NativeSyntheticEvent<{ key: string }>) => void;
  children: ReactNode;
  style: { flex: number };
}

export const NativeInput: ComponentType<InputProps> | null = Platform.OS !== "web" && requireOptionalNativeModule("FleetdComposerInput")
  ? requireNativeView<InputProps>("FleetdComposerInput") : null;

const styles = StyleSheet.create({
  sheet: { borderRadius: shape.float, borderCurve: "continuous", borderWidth: StyleSheet.hairlineWidth, overflow: "hidden", paddingBottom: space.sm },
  header: { flexDirection: "row", alignItems: "center", paddingHorizontal: space.md, paddingVertical: space.sm },
  title: { flex: 1, fontWeight: "600" },
  list: { maxHeight: 208 },
  row: { flexDirection: "row", alignItems: "center", marginHorizontal: space.sm, paddingHorizontal: space.sm, minHeight: TOUCH, gap: space.sm, borderRadius: shape.pickerRow, borderCurve: "continuous" },
  label: { flexGrow: 1, flexShrink: 1, fontWeight: "500" },
  detail: { flexShrink: 1 },
});
