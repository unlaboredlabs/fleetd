// A chat's file opened on the phone: shown in iOS's own previewer (Quick Look: PDFs, Office files, CSV, Markdown,
// text, code), with Share in its corner; or handed to the share sheet as itself (its name and type), for Share and a
// file Quick Look can't show. It is written to a folder of its own under the cache first: there, the name the hub gave
// it (`hub.json`, `avatar-….jpg`) never replaces a file the app keeps.
import { requireOptionalNativeModule } from "expo";
import { getRandomBytes } from "expo-crypto";
import { Directory, File, Paths } from "expo-file-system";
import { Platform, Share, ToastAndroid } from "react-native";
import type { AttachmentGetOutput } from "./desktop";

/** Quick Look (modules/quick-look); null in a build from before it, which shares instead. */
const quickLook = requireOptionalNativeModule<{ preview(uri: string): Promise<boolean> }>("FleetdQuickLook");

const onDisk = async (name: string, write: (file: File) => unknown): Promise<string> => {
  const folder = new Directory(Paths.cache, "shared", Array.from(getRandomBytes(8), (b) => b.toString(16).padStart(2, "0")).join(""));
  folder.create({ intermediates: true });
  const file = new File(folder, name.replace(/[/\\]/gu, "-").replace(/^\.*$/u, "file"));
  await write(file);
  return file.uri;
};

const fileOnDisk = (a: AttachmentGetOutput): Promise<string> => onDisk(a.name, (f) => f.write(a.dataB64, { encoding: "base64" }));

export const shareFile = async (a: AttachmentGetOutput): Promise<void> => {
  await Share.share({ url: await fileOnDisk(a) });
};

/** Shows the file in Quick Look; one it can't show, or a build without it, goes to the share sheet. */
export const openFile = async (a: AttachmentGetOutput): Promise<void> => {
  const uri = await fileOnDisk(a);
  if (quickLook !== null && (await quickLook.preview(uri))) return;
  await Share.share({ url: uri });
};

/** Where Android's picker opens: Documents. Its own start, the whole storage, is a folder it refuses. */
const DOCUMENTS = "content://com.android.externalstorage.documents/document/primary%3ADocuments";

/** A report's words, or the bytes of a file a report's page made. */
type Page = { readonly name: string; readonly mime: string } & ({ readonly text: string } | { readonly dataB64: string });

const writeTo = (file: File, page: Page): unknown => ("text" in page ? file.write(page.text) : file.write(page.dataB64, { encoding: "base64" }));

/**
 * Hands a report, or a file its page made, on as a file: iOS's share sheet, to print, save or send it. Android's (React Native's) takes no file, so
 * the person picks a folder there and it is saved in it; backing out of the picker is no failure.
 */
export const sharePage = async (page: Page): Promise<void> => {
  if (Platform.OS === "ios") {
    await Share.share({ url: await onDisk(page.name, (f) => writeTo(f, page)) });
    return;
  }
  let folder: Directory;
  try {
    folder = await Directory.pickDirectoryAsync(DOCUMENTS);
  } catch {
    return;
  }
  await writeTo(folder.createFile(page.name, page.mime), page);
  ToastAndroid.show("Saved", ToastAndroid.SHORT);
};
