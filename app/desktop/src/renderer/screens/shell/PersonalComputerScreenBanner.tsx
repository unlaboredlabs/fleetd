// Quiet in-window banner while a bot uses this computer on a Mac (background app control vs pointer & keyboard
// fallback). Nothing flashes or steals focus; Stop ends the action immediately and releases any held key or button.
import { MousePointer2 } from "lucide-react";
import { personalComputerBannerCopy, type PersonalComputerBannerInfo } from "../../../shared/macPersonalScreen";
import { Button, Text } from "../../ui";
import s from "./PersonalComputerScreenBanner.module.css";

export interface PersonalComputerScreenBannerProps {
  readonly active: PersonalComputerBannerInfo;
  readonly stopping?: boolean;
  readonly onStop: () => void;
}

export function PersonalComputerScreenBanner({ active, stopping = false, onStop }: PersonalComputerScreenBannerProps) {
  const copy = personalComputerBannerCopy(active);
  return (
    <div
      className={s.line}
      role="status"
      data-banner="personal-computer"
      data-input-mode={active.inputMode}
    >
      <span className={s.indicator} aria-hidden>
        {copy.pointerKeys ? <MousePointer2 size={14} strokeWidth={2} /> : <span className={s.dot} />}
      </span>
      <Text size="sm" className={s.words}>
        <Text size="sm" strong>
          {copy.lead}
        </Text>
        {copy.detail ? (
          <Text size="sm" tone="quiet">
            {` · ${copy.detail}`}
          </Text>
        ) : null}
      </Text>
      <Button
        size="sm"
        variant="secondary"
        className={s.stop}
        disabled={stopping}
        onClick={onStop}
      >
        {stopping ? "Stopping…" : copy.stopLabel}
      </Button>
    </div>
  );
}
