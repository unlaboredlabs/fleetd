// The chat's list button glyph (three horizontal lines with an optional unread/waiting dot nested at the top-right
// of the lines), shared across normal iPhones (ListMenuIcon inside the glass bar button), Android (AndroidListSync),
// and the folded iPhone Duo's native side-strip bar item (ListBarImage, rendered to a synchronously decoded data: PNG
// as MeImage.tsx does).
import { useEffect, useRef } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Circle, Line } from "react-native-svg";

/** Icon box in points, sized to match iOS 26's SF Symbol glyphs inside a glass bar button. */
export const LIST_ICON_SIZE = 28;

function ListMenuShapes({ ink, dotColor }: { ink: string; dotColor?: string | undefined }) {
  return (
    <>
      <Line x1={5.5} y1={9.5} x2={dotColor === undefined ? 22.5 : 16.5} y2={9.5} stroke={ink} strokeWidth={2.1} strokeLinecap="round" />
      <Line x1={5.5} y1={14.5} x2={22.5} y2={14.5} stroke={ink} strokeWidth={2.1} strokeLinecap="round" />
      <Line x1={5.5} y1={19.5} x2={22.5} y2={19.5} stroke={ink} strokeWidth={2.1} strokeLinecap="round" />
      {dotColor === undefined ? null : <Circle cx={21.5} cy={7.5} r={3.6} fill={dotColor} />}
    </>
  );
}

/** Inline three-line list icon with its unread/waiting dot on the lines, matching ListBarImage on the Duo. */
export function ListMenuIcon({
  ink,
  dotColor,
  size = LIST_ICON_SIZE,
}: {
  ink: string;
  dotColor?: string | undefined;
  size?: number;
}) {
  return (
    <Svg width={size} height={size} viewBox="0 0 28 28">
      <ListMenuShapes ink={ink} dotColor={dotColor} />
    </Svg>
  );
}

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
        <ListMenuShapes ink={ink} dotColor={dotColor} />
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({
  away: { position: "absolute", left: -1000, top: 0, width: LIST_ICON_SIZE, height: LIST_ICON_SIZE },
});
