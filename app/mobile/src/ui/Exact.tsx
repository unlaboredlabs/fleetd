// Text as it is, for an approval: each character that hides or reorders text as its mark (exact.ts), and a copy of it
// unmarked on a long press.
import * as Clipboard from "expo-clipboard";
import { useEffect, useState } from "react";
import { StyleSheet, Text } from "react-native";
import { exactRuns, type Run } from "../exact";
import { mono, useTheme } from "../theme";
import { haptics } from "./haptics";

/** `text` in its own isolate, each hidden character as its mark. Inside a <Text>. */
export function Exact({ text, lines = false, ltr = false }: { text: string; lines?: boolean; ltr?: boolean }) {
  return <Runs runs={exactRuns(text, { lines, ltr })} />;
}

export function Runs({ runs }: { runs: readonly Run[] }) {
  const t = useTheme();
  return runs.map((r, i) =>
    r.mark ? (
      <Text key={i} style={[styles.mark, { color: t.label, backgroundColor: t.warningSoft }]}>
        {r.text}
      </Text>
    ) : (
      r.text
    ),
  );
}

/** Copies `text` as it is, and for a moment says so. */
export const useCopy = (text: string): { copied: boolean; copy: () => void } => {
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1600);
    return () => clearTimeout(timer);
  }, [copied]);
  const copy = () => {
    void Clipboard.setStringAsync(text);
    haptics.success();
    setCopied(true);
  };
  return { copied, copy };
};

const styles = StyleSheet.create({
  mark: { fontFamily: mono, fontSize: 12, fontWeight: "600" },
});
