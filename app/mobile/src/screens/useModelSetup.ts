import { useNavigation, type NavigationProp } from "@react-navigation/native";
import type { SettingsParams } from "../hubContext";
import { metrics } from "../metricsDevice";

export function useModelSetup() {
  const navigation = useNavigation<NavigationProp<SettingsParams>>();
  const fromSettings = navigation.getState().routes[0]?.name === "Settings";
  const connected = () => {
    metrics.did("account_connected");
    if (!fromSettings && navigation.isFocused()) navigation.getParent()?.goBack();
  };
  return { fromSettings, connected };
}
