import { requireOptionalNativeModule } from "expo";
import { useEffect, useState } from "react";
import { useWindowDimensions } from "react-native";
import { useStrip } from "../ui/pane";

type Fold = { x: number; width: number } | null;
interface Hinge {
  fold(): Promise<Fold>;
  addListener(name: "onFold", listener: (event: { fold: Fold }) => void): { remove(): void };
}

export function usePhonePane(enabled: boolean) {
  const { width } = useWindowDimensions();
  const strip = useStrip();
  const [fold, setFold] = useState<Fold>(null);
  useEffect(() => {
    if (!enabled) return;
    const hinge = requireOptionalNativeModule<Hinge>("FleetdHinge");
    if (!hinge) return;
    let pending = true;
    const subscription = hinge.addListener("onFold", (event) => {
      pending = false;
      setFold(event.fold);
    });
    void hinge.fold().then((value) => { if (pending) setFold(value); });
    return () => {
      pending = false;
      subscription.remove();
    };
  }, [enabled, width]);
  if (!enabled || !fold) return undefined;
  const left = fold.x - (strip?.left ?? 0);
  const right = width - fold.x - fold.width - (strip?.right ?? 0);
  return Math.min(left, right) < 280 ? undefined : { left, right, gap: fold.width };
}
