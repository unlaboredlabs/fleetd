import { useNavigation, type NavigationProp } from "@react-navigation/native";
import type { RootParams } from "../hubContext";
import { Button } from "./Button";

/** The one way out of a stopped bot, wherever it says it stopped. */
export function OpenModels() {
  const navigation = useNavigation<NavigationProp<RootParams>>();
  return <Button label="Open AI & models" size="small" onPress={() => navigation.navigate("Settings", { screen: "ConnectModel" })} />;
}
