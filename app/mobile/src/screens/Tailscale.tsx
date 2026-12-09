// Tailscale's row, which the chats list's first run offers beside fleetd's computers: Connect (an admin's), its
// sign-in or approval while it waits, then the tailnet with Disconnect. The desktop's Connections has the rest.
import { Alert, Linking } from "react-native";
import Svg, { Circle } from "react-native-svg";
import type { TailnetState } from "../../../desktop/src/shared/contracts";
import { tailnetCanConnect, tailnetLineOf, TAILSCALE_MACHINES_URL, tailnetWordOf } from "../desktop";
import { useHub } from "../hubContext";
import { CONNECT_WAIT_MS } from "../machines";
import { useTheme } from "../theme";
import { haptics } from "../ui/haptics";
import { ListRow } from "../ui/List";
import { confirmDestructive, errorWords, pick } from "./manage/parts";

const DOTS: ReadonlyArray<readonly [number, number, boolean]> = [
  [3, 3, false],
  [10, 3, false],
  [17, 3, false],
  [3, 10, true],
  [10, 10, true],
  [17, 10, true],
  [3, 17, false],
  [10, 17, true],
  [17, 17, false],
];

/** Tailscale's nine dots, white on its tile. */
function TailscaleMark({ size = 15 }: { size?: number }) {
  return (
    <Svg width={size} height={size} viewBox="0 0 20 20">
      {DOTS.map(([x, y, full]) => (
        <Circle key={`${String(x)}-${String(y)}`} cx={x} cy={y} r={2.4} fill="#FFFFFF" opacity={full ? 1 : 0.35} />
      ))}
    </Svg>
  );
}

/** Tailscale: Connect (an admin's), its sign-in or approval while it waits, then the tailnet with Disconnect. */
export function TailscaleRow({ state, admin, reload }: { state: TailnetState; admin: boolean; reload: () => void }) {
  const t = useTheme();
  const { session } = useHub();
  const word = tailnetWordOf(state);
  const line = tailnetLineOf(state, admin);
  const off = () =>
    confirmDestructive({
      title: state.status === "connected" ? "Disconnect Tailscale?" : "Stop connecting Tailscale?",
      message: "Agents lose access to your Tailscale network at once, and so do the custom MCP servers on it.",
      button: "Disconnect",
      onConfirm: () =>
        void session.call("tailnet_disconnect", {}).then((out) => {
          if (out.ok) haptics.success();
          else Alert.alert("Not disconnected", errorWords(out.error));
          reload();
        }),
    });
  const press = () => {
    haptics.tap();
    if (state.status === "connected") return pick("Tailscale", ["Disconnect"], off);
    if (state.status === "login" && state.loginUrl !== undefined) {
      const url = state.loginUrl;
      return pick("Tailscale", ["Open Sign-In", "Cancel Connecting"], (i) => (i === 0 ? void Linking.openURL(url) : off()));
    }
    if (state.status === "approve") return pick("Tailscale", ["Open Tailscale", "Cancel Connecting"], (i) => (i === 0 ? void Linking.openURL(TAILSCALE_MACHINES_URL) : off()));
    // As long as the hub can take: a first Connect downloads Tailscale, starts it and waits for its sign-in page.
    void session.call("tailnet_connect", {}, CONNECT_WAIT_MS).then((out) => {
      reload();
      if (!out.ok) return Alert.alert("Not connected", errorWords(out.error));
      const url = (out.output as TailnetState).loginUrl;
      if (url !== undefined) void Linking.openURL(url);
    });
    setTimeout(reload, 1_000);
  };
  const acts = admin && (state.status === "connected" || state.status === "login" || state.status === "approve" || tailnetCanConnect(state));
  const value = word?.text ?? (acts ? "Connect" : undefined);
  const color = word === null ? (acts ? t.accent : t.secondary) : word.tone === "danger" ? t.danger : word.tone === "warning" ? t.warning : t.secondary;
  return (
    <ListRow
      title="Tailscale"
      mark={<TailscaleMark />}
      tint="#242424"
      {...(line === null ? {} : { detail: line.text })}
      {...(value === undefined ? {} : { value })}
      valueColor={color}
      {...(state.status === "connected" ? { valueDot: t.success } : {})}
      chevron={false}
      {...(acts ? { onPress: press } : {})}
    />
  );
}
