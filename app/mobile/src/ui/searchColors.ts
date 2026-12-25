import { Platform } from "react-native";
import type { Palette } from "../theme";

/**
 * A search field's colours. iOS draws its own as the phone turns dark or light; Android keeps the icon, the hint and what
 * is typed as they were when the bar was made unless each is named.
 */
export const searchColors = (t: Palette) => (Platform.OS === "ios" ? { tintColor: t.accent } : { tintColor: t.accent, textColor: t.label, hintTextColor: t.secondary, headerIconColor: t.label });
