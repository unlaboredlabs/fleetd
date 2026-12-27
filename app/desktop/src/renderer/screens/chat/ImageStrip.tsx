// Several pictures in one message, folded: one strip at a fixed height, each picture a tile cropped to fill it, side by
// side with even gaps, at most STRIP_TILES of them; past that the last tile says how many more there are ("+3"). A tile
// opens the viewer on its picture, which steps through the strip's (ImageViewer.tsx). The strip's box is the same from
// the first frame whatever the pictures' sizes, so nothing moves as they come. A picture sent alone, or an image block
// alone, shows as itself (Bubble.tsx, blocks/Media.tsx).
import { ImageOff } from "lucide-react";
import { memo, useState } from "react";
import { PREVIEW_SIDE } from "../../../shared/transfer";
import { useToolQuery } from "../../src/data/react";
import { cx } from "../../ui";
import { useSeen } from "../live";
import { PictureMenu, usePicture } from "./picture";
import { STRIP_BOX, type Shot } from "./shots";
import type { ProjectRef } from "./slots";
import { useOpenImage } from "./viewing";
import st from "./strip.module.css";

/** At most this many tiles show, the last saying how many more; strip.module.css draws the strip's size. */
export const STRIP_TILES = 4;

/** The tiles a strip of `count` pictures shows, and how many more the last of them stands for. */
export const stripTiles = (count: number): { readonly shown: number; readonly more: number } => {
  const shown = Math.min(count, STRIP_TILES);
  return { shown, more: count - shown };
};

const labelOf = (shot: Shot): string => shot.caption ?? shot.name ?? "image";

const Tile = memo(function Tile({ project, shot, seen, more }: { project: ProjectRef; shot: Shot; seen: boolean; more: number }) {
  const open = useOpenImage();
  // The preview the viewer opens on too, so it shows at once.
  const got = useToolQuery("attachment_get", { projectRef: project, attachmentId: shot.attachmentId, maxSide: PREVIEW_SIDE.desktop }, { enabled: seen });
  const [loaded, setLoaded] = useState(false);
  const picture = usePicture(project, { attachmentId: shot.attachmentId, name: shot.name ?? got.data?.name });
  const label = labelOf(shot);
  const data = got.data;
  return (
    <PictureMenu actions={picture}>
      <button
        type="button"
        className={st.tile}
        onClick={() => open?.(shot.attachmentId)}
        aria-label={more > 0 ? `Open ${label}, and ${String(more)} more` : `Open ${label}`}
        title={more > 0 ? undefined : label}
        data-loaded={loaded ? "" : undefined}
        aria-busy={data === undefined && !got.isError}
      >
        {data !== undefined ? <img className={st.image} src={`data:${data.mime};base64,${data.dataB64}`} alt="" draggable={false} onLoad={() => setLoaded(true)} /> : null}
        {got.isError ? <ImageOff className={st.broken} aria-hidden /> : null}
        {more > 0 ? (
          <span className={st.more} aria-hidden>
            {`+${String(more)}`}
          </span>
        ) : null}
      </button>
    </PictureMenu>
  );
});

/** Two or more pictures as one strip; `shots` in the order the viewer steps through them. */
export const ImageStrip = memo(function ImageStrip({ project, shots, className }: { project: ProjectRef; shots: readonly Shot[]; className?: string | undefined }) {
  // Read once the strip has been on screen, as a single picture is (Bubble.tsx).
  const [seen, box] = useSeen();
  const { shown, more } = stripTiles(shots.length);
  return (
    <div ref={box} className={cx(st.strip, className)} role="group" aria-label={`${String(shots.length)} images`} data-strip={shots.length} style={{ ...STRIP_BOX, gridTemplateColumns: `repeat(${String(shown)}, minmax(0, 1fr))` }}>
      {shots.slice(0, shown).map((shot, n) => (
        <Tile key={shot.attachmentId} project={project} shot={shot} seen={seen} more={n === shown - 1 ? more : 0} />
      ))}
    </div>
  );
});
