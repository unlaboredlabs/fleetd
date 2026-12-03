// A photo from the camera or the library, made fit to send before it goes up (Composer.tsx): at most PHOTO_SIDE pixels
// on its long side, JPEG at PHOTO_QUALITY, drawn upright as its EXIF said and written again with no EXIF at all, so its
// GPS position never leaves the phone. A 12 MP photo (4032x3024, a 2.8 MB HEIC; 4.6 MB as a JPEG at 0.85) is 0.3 to
// 0.85 MB here (a detailed one was 1.35 MB at 2048 and 0.8): on a good link two calls up (upload.ts), and still more
// than an agent's vision reads (1568 px). PNGs (screenshots, whose text must stay sharp) and files go as they are. It
// takes expo-image-manipulator's native module; a bundle on a build made before it sends the photo as the picker gave it. Pure but for the module it is given, so it is unit-tested.

/** The long side a photo goes up at, in pixels. */
export const PHOTO_SIDE = 1600;
/** Its JPEG quality, 0 to 1. */
export const PHOTO_QUALITY = 0.75;

/**
 * The library picker's options. With a manipulator (fitPhoto writes every photo again anyway), the photo's own file
 * as the library holds it, a HEIC as HEIC, at quality 1: expo-image-picker then only copies it (its fast path), where
 * asking for a compatible JPEG at 0.85 had it decode a 12 MP photo and encode it again while the picker held the
 * screen, before the photo could even show in the tray. Without one, a JPEG the workspace takes, made there, as before.
 * `mode` is expo-image-picker's own enum, given so this stays pure.
 */
export const libraryPick = <M>(fits: boolean, mode: { readonly current: M; readonly compatible: M }) => ({
  mediaTypes: ["images" as const],
  allowsMultipleSelection: true,
  selectionLimit: 10,
  quality: fits ? 1 : 0.85,
  preferredAssetRepresentationMode: fits ? mode.current : mode.compatible,
});

/** Whether a picked image is written again as a JPEG (fitPhoto): a PNG (a screenshot, its text sharp) or a GIF goes as it is. */
export const refits = (name: string): boolean => !/\.(png|gif)$/iu.test(name);

/** A photo's name once fitPhoto wrote it as a JPEG: `IMG_0143.heic` goes up as `IMG_0143.jpg`. */
export const jpegName = (name: string): string => `${name.replace(/\.[a-z0-9]+$/iu, "")}.jpg`;

/** What the picker says of a photo. */
export interface PickedPhoto {
  readonly uri: string;
  readonly width?: number | undefined;
  readonly height?: number | undefined;
}

/** expo-image-manipulator's part this takes (ImageManipulator.manipulate…saveAsync). */
export interface Manipulator {
  manipulate(uri: string): {
    resize(size: { width?: number | null; height?: number | null }): unknown;
    renderAsync(): Promise<{ saveAsync(options: { compress: number; format: "jpeg" }): Promise<{ uri: string }> }>;
  };
}

/** The resize a photo of this size takes, its long side to PHOTO_SIDE; none when it is that small already or unknown. */
export const resizeFor = (width: number | undefined, height: number | undefined): { readonly width: number } | { readonly height: number } | undefined => {
  if (width === undefined || height === undefined || width <= 0 || height <= 0) return undefined;
  if (Math.max(width, height) <= PHOTO_SIDE) return undefined;
  return width >= height ? { width: PHOTO_SIDE } : { height: PHOTO_SIDE };
};

/**
 * The photo as it goes up: its file written again by `manipulator` (shrunk when larger than PHOTO_SIDE; re-encoded
 * either way, which drops its EXIF and GPS), or the picker's own when there is no manipulator or it fails.
 */
export const fitPhoto = async (photo: PickedPhoto, manipulator: Manipulator | null): Promise<string> => {
  if (manipulator === null) return photo.uri;
  try {
    const context = manipulator.manipulate(photo.uri);
    const size = resizeFor(photo.width, photo.height);
    if (size !== undefined) context.resize(size);
    const image = await context.renderAsync();
    return (await image.saveAsync({ compress: PHOTO_QUALITY, format: "jpeg" })).uri;
  } catch {
    return photo.uri;
  }
};
