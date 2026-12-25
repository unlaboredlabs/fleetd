// The app's own native windows (a file window, a message box), counted while one is up: a restart into an update would
// take it from under the person (quiet.ts), and no page knows of it. Every one main shows goes through here. A page's
// own file window (an <input type=file>) is the page's to say (renderer/src/held.ts).
import { dialog, type BaseWindow, type MessageBoxOptions, type MessageBoxReturnValue, type OpenDialogOptions, type OpenDialogReturnValue, type SaveDialogOptions, type SaveDialogReturnValue } from "electron";

let up = 0;

/** A file window or message box of the app's is up. */
export const dialogUp = (): boolean => up > 0;

/** `shown`, counted as up until it is answered. */
const counted = <T>(shown: Promise<T>): Promise<T> => {
  up += 1;
  return shown.finally(() => (up -= 1));
};

// Each on `win`, or on its own with none.
export const showOpenDialog = (win: BaseWindow | null, options: OpenDialogOptions): Promise<OpenDialogReturnValue> =>
  counted(win === null ? dialog.showOpenDialog(options) : dialog.showOpenDialog(win, options));
export const showSaveDialog = (win: BaseWindow | null, options: SaveDialogOptions): Promise<SaveDialogReturnValue> =>
  counted(win === null ? dialog.showSaveDialog(options) : dialog.showSaveDialog(win, options));
export const showMessageBox = (win: BaseWindow | null, options: MessageBoxOptions): Promise<MessageBoxReturnValue> =>
  counted(win === null ? dialog.showMessageBox(options) : dialog.showMessageBox(win, options));
