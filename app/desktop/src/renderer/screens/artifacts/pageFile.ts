// A file a bot's page made and the person saves: the page's frame hands its bytes over (shared/artifactPage.ts), and the
// app saves them as it saves its own files.
import { dataUrl, PAGE_FILE_MAX, PAGE_FILE_TOO_BIG, PAGE_FILE_UNREADABLE } from "../../../shared/artifactLink";
import { pageFileName } from "../../../shared/files";
import type { SaveOutcome } from "../../../shared/hub";
import { toast } from "../../ui";
import { saySaved } from "../files/saved";
import { errorText } from "../settings/hub";

const save = async (name: string, file: Blob | string): Promise<SaveOutcome> => {
  const bytes = typeof file === "string" ? dataUrl(file)?.bytes : file.size > PAGE_FILE_MAX ? "big" : new Uint8Array(await file.arrayBuffer());
  if (bytes === undefined) return { ok: false, message: PAGE_FILE_UNREADABLE };
  if (bytes === "big" || bytes.byteLength > PAGE_FILE_MAX) return { ok: false, message: PAGE_FILE_TOO_BIG };
  return window.fleetd.files.savePageFile({ name, bytes });
};

export const savePageFile = async (given: string, file: Blob | string): Promise<void> => {
  const name = pageFileName(given);
  saySaved(await save(name, file).catch((e: unknown) => ({ ok: false as const, message: errorText(e) })), name);
};

/** Keep an image extension, even if the page suggests some other kind of file. */
const imageName = (name: string, file: Blob | string): string => {
  const type = typeof file === "string" ? file.slice(5, file.indexOf(",")) : file.type;
  const format = /^image\/(png|jpe?g|gif|webp|avif|bmp|svg\+xml|x-icon)(?:;|$)/iu.exec(type)?.[1]?.toLowerCase();
  const ext = format === "svg+xml" ? "svg" : format === "x-icon" ? "ico" : format === "jpeg" ? "jpg" : format ?? "img";
  if (name.toLowerCase().endsWith(`.${ext}`) || (ext === "jpg" && /\.jpeg$/iu.test(name))) return name;
  return `${name}.${ext}`;
};

/** The app's CSP allows only data: images. Decode as an image (including SVG) and copy its original-size pixels. */
const picturePng = async (file: Blob | string): Promise<Uint8Array> => {
  if (typeof file !== "string" && file.size > PAGE_FILE_MAX) throw new Error(PAGE_FILE_TOO_BIG);
  const img = new Image();
  img.src = typeof file === "string" ? file : `data:${file.type};base64,${new Uint8Array(await file.arrayBuffer()).toBase64()}`;
  await img.decode();
  const canvas = new OffscreenCanvas(img.naturalWidth, img.naturalHeight);
  const context = canvas.getContext("2d");
  if (context === null) throw new Error(PAGE_FILE_UNREADABLE);
  context.drawImage(img, 0, 0);
  const png = await canvas.convertToBlob();
  if (png.size > PAGE_FILE_MAX) throw new Error(PAGE_FILE_TOO_BIG);
  return new Uint8Array(await png.arrayBuffer());
};

export const pageImageMenu = async (name: string, file: Blob | string): Promise<void> => {
  const bridge = window.fleetd.files.pageImage;
  if (!bridge || (typeof file === "string" && !/^data:/iu.test(file))) return;
  const action = await bridge.menu();
  if (action === "save") await savePageFile(imageName(name, file), file);
  if (action === "copy") {
    try {
      await bridge.copyPng(await picturePng(file));
      toast({ title: "Image copied", key: "picture-copy" });
    } catch (e) {
      toast({ tone: "danger", title: "Couldn’t copy image", description: errorText(e) });
    }
  }
};
