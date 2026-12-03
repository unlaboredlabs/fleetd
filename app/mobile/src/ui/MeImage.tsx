// The person's avatar as a picture for iOS's bar button (screens/Chats.tsx meItem): their photo cut round, else their
// initial in white on a plain solid disc (ME_DISC), no gradient and no rim, set inside the button's glass as iOS 26's
// account buttons are. A bar button shows an image, not a view, and it is the only kind iOS moves into the iPhone Duo's
// side strip: so the avatar is drawn once offscreen and read back as a PNG.
import { useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import Svg, { Circle, ClipPath, Defs, Image, Text } from "react-native-svg";

/** The button's size in points, as iOS 26's glass bar buttons beside it (+, the filters). */
export const ME_BUTTON = 48;

/** The disc's share of the button: the glass shows round it, as round + beside it. */
const DISC = 0.72;

/** The disc's fill under a white initial: one quiet slate, a step lighter at night so it stands off the black. */
export const ME_DISC = { light: "#4A5560", dark: "#5C6772", ink: "#FFFFFF" } as const;

export function MeImage({ initial, photo, dark, onImage }: { initial: string; photo: string | undefined; dark: boolean; onImage: (uri: string) => void }) {
  const ref = useRef<Svg>(null);
  // A photo is drawn once it has loaded, or the PNG would hold the letter alone.
  const [loaded, setLoaded] = useState<string | undefined>(undefined);
  const ready = photo === undefined || loaded === photo;
  const c = ME_BUTTON / 2;
  const r = (ME_BUTTON * DISC) / 2;
  const size = r * 2;
  useEffect(() => {
    if (!ready) return;
    // After the frame that draws it.
    // In points: iOS draws it at the screen's scale (3x on these phones), which the bar reads back (Chats.tsx meItem).
    const timer = setTimeout(() => ref.current?.toDataURL((b64) => onImage(`data:image/png;base64,${b64}`), { width: ME_BUTTON, height: ME_BUTTON }), 0);
    return () => clearTimeout(timer);
  }, [initial, photo, dark, ready, onImage]);
  return (
    <View pointerEvents="none" style={styles.away} importantForAccessibility="no-hide-descendants" accessibilityElementsHidden>
      <Svg ref={ref} width={ME_BUTTON} height={ME_BUTTON} viewBox={`0 0 ${ME_BUTTON} ${ME_BUTTON}`}>
        <Defs>
          <ClipPath id="round">
            <Circle cx={c} cy={c} r={r} />
          </ClipPath>
        </Defs>
        <Circle cx={c} cy={c} r={r} fill={dark ? ME_DISC.dark : ME_DISC.light} />
        <Text x={c} y={c + size * 0.46 * 0.36} textAnchor="middle" fontSize={size * 0.46} fontWeight="500" fill={ME_DISC.ink}>
          {initial}
        </Text>
        {photo === undefined ? null : (
          <Image href={{ uri: photo }} x={c - r} y={c - r} width={size} height={size} preserveAspectRatio="xMidYMid slice" clipPath="url(#round)" onLoad={() => setLoaded(photo)} />
        )}
      </Svg>
    </View>
  );
}

const styles = StyleSheet.create({ away: { position: "absolute", left: -1000, top: 0, width: ME_BUTTON, height: ME_BUTTON } });
