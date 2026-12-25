import { useNavigation, type NavigationProp } from "@react-navigation/native";
import { Text } from "react-native";
import { endsStop, type ModelStop } from "../desktop";
import { shallowEqual, useHubSelect, type RootParams } from "../hubContext";
import { endsElsewhere } from "../lists";
import { type, useTheme } from "../theme";
import { Button } from "./Button";

/** Whether this phone's person can end the stop, so its way out shows. */
export function useEndsStop(stop: ModelStop | undefined): boolean {
  const who = useHubSelect((s) => ({ me: s.me, admin: s.admin === true }), shallowEqual);
  return endsStop(stop, who?.me, who?.admin === true);
}

/** The one way out of a stopped bot, wherever it says it stopped, for who can end it. */
export function OpenModels({ stop }: { stop: ModelStop }) {
  const navigation = useNavigation<NavigationProp<RootParams>>();
  const t = useTheme();
  const elsewhere = endsElsewhere(stop);
  if (elsewhere !== undefined) return <Text style={[type.subhead, { color: t.secondary }]}>{elsewhere}</Text>;
  return <Button label="Open AI & models" size="small" onPress={() => navigation.navigate("Settings", { screen: "ConnectModel" })} />;
}
