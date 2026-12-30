// The chat's list button with its unread/waiting dot as an image for iOS's native bar item in the folded iPhone Duo's
// side strip (screens/Chat.tsx stripBar). Mirrors MeImage.tsx: iOS only moves its own UIBarButtonItem images into the
// Duo's vertical side strip, and patches/react-native-screens decodes data: PNGs synchronously as the item is created.
import { useEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Circle, Line } from "react-native-svg";

/** Icon box in points, sized to match iOS 26's SF Symbol glyphs inside a glass bar button. */
export const LIST_ICON_SIZE = 28;

export function ListBarImage({
  ink,
  dotColor,
  onImage,
}: {
  ink: string;
  dotColor: string;
  onImage: (uri: string) => void;
}) {
  const ref = useRef<Svg>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      ref.current?.toDataURL((b64) => onImage(`data:image/png;base64,${b64}`), { width: LIST_ICON_SIZE, height: LIST_ICON_SIZE });
    }, 0);
    return () => clearTimeout(timer);
  }, [ink, dotColor, onImage]);

  return (
    <View pointerEvents="none" style={styles.away} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      <Svg ref={ref} width={LIST_ICON_SIZE} height={LIST_ICON_SIZE} viewBox="0 0 28 28">
        <Line x1={5.5} y1={9.5} x2={16.5} y2={9.5} stroke={ink} strokeWidth={2.1} strokeLinecap="round" />
        <Line x1={5.5} y1={14.5} x2={22.5} y2={14.5} stroke={ink} strokeWidth={2.1} strokeLinecap="round" />
        <Line x1={5.5} y1={19.5} x2={22.5} y2={19.5} stroke={ink} strokeWidth={2.1} strokeLinecap="round" />
        <Circle cx={21.5} cy={7.5} r={3.6} fill={dotColor} />
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  away: { position: "absolute", left: -1000, top: 0, width: LIST_ICON_SIZE, height: LIST_ICON_SIZE },
});
