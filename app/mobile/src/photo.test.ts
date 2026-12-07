// A photo made fit to send: shrunk to PHOTO_SIDE on its long side, re-encoded (which drops its EXIF and GPS), and the
// picker's own on a build without the module or when it fails.
import { describe, expect, it } from "vitest";
import { fitPhoto, PHOTO_QUALITY, type Manipulator } from "./photo";

const fake = (fails = false) => {
  const done: Array<{ uri: string; resize?: unknown; saved?: unknown }> = [];
  const m: Manipulator = {
    manipulate: (uri) => {
      const run: { uri: string; resize?: unknown; saved?: unknown } = { uri };
      done.push(run);
      return {
        resize: (size) => (run.resize = size),
        renderAsync: async () => {
          if (fails) throw new Error("no memory");
          return {
            saveAsync: async (options) => {
              run.saved = options;
              return { uri: "file:///cache/fit.jpg" };
            },
          };
        },
      };
    },
  };
  return { m, done };
};

describe("fitPhoto", () => {

  it("writes a small one again too, so its EXIF and GPS never go up", async () => {
    const { m, done } = fake();
    expect(await fitPhoto({ uri: "file:///s.jpg", width: 1200, height: 900 }, m)).toBe("file:///cache/fit.jpg");
    expect(done[0]?.resize).toBeUndefined();
    expect(done[0]?.saved).toEqual({ compress: PHOTO_QUALITY, format: "jpeg" });
  });
});
