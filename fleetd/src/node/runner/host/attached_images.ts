// Chat attachment lines come from hub/intake/attachments.ts (place). Include the actual delivered images on
// start and steer, without putting binary data into the node command, message history or logs. Other files and
// images too large for one prompt remain available on disk. A line in a prompt is not authority to leave the
// attachments folder, follow a symlink, or open a device.
import { readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { attachmentPathOk } from "../../sessions/file_rules.ts";

export function attachedImages(cwd: string, text: string): string[] {
  const urls: string[] = [];
  let left = 16 * 1024 * 1024;
  for (const [, path] of text.matchAll(/^  - (\.fleetd\/attachments\/[^\n]+) \(F\d+, an image, [^)\n]+\);/gmu)) {
    if (!path || !attachmentPathOk(path)) continue;
    try {
      const file = join(realpathSync(cwd), path);
      if (realpathSync(file) !== file) continue;
      const stat = statSync(file);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > left) continue;
      const data = readFileSync(file);
      const magic = data.subarray(0, 4).toString("hex");
      const mime = magic === "89504e47" ? "png" : magic.startsWith("ffd8ff") ? "jpeg" : magic === "47494638" ? "gif" : data.toString("ascii", 8, 12) === "WEBP" ? "webp" : undefined;
      if (!mime) continue;
      urls.push(`data:image/${mime};base64,${data.toString("base64")}`);
      left -= data.length;
    } catch {
      // A file removed since delivery is still named in the message, with its id for attachment_read.
    }
  }
  return urls;
}
