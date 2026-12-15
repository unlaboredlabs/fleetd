import { useNavigation, type NavigationProp } from "@react-navigation/native";
import type { SettingsParams } from "../hubContext";

export function useModelSetup() {
  const navigation = useNavigation<NavigationProp<SettingsParams>>();
  const fromSettings = navigation.getState().routes[0]?.name === "Settings";
  const connected = () => {
    if (!fromSettings && navigation.isFocused()) navigation.getParent()?.goBack();
  };
  return { fromSettings, connected };
}
