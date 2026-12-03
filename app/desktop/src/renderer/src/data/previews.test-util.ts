// A map in place of IndexedDB for the kept previews' tests (previews.ts PreviewDisk).
import type { KeptPreview, PreviewDisk } from "./previews";

export const mapDisk = () => {
  const rows = new Map<string, KeptPreview>();
  const disk: PreviewDisk = {
    get: (key) => Promise.resolve(rows.get(key)),
    put: (row) => Promise.resolve(void rows.set(row.key, row)),
    list: () => Promise.resolve([...rows.values()].map(({ key, size, used }) => ({ key, size, used }))),
    remove: (keys) => Promise.resolve(keys.forEach((k) => rows.delete(k))),
    clear: () => Promise.resolve(rows.clear()),
  };
  return { disk, rows };
};
