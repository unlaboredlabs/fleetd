// Appearance on a fake disk: System until Light or Dark is kept, and the choice set as the app's own interface style.
import { describe, expect, it, vi } from "vitest";

const writes: string[] = [];
const schemes: string[] = [];
vi.mock("expo-file-system", () => ({
  Paths: { document: "/documents" },
  File: class {
    exists = false;
    textSync = () => "{}";
    write = async (text: string) => void writes.push(text);
  },
}));
vi.mock("react-native", () => ({ Appearance: { setColorScheme: (s: string) => void schemes.push(s) } }));

const { LOOKS, parseLook, setLook } = await import("./appearance");

describe("Appearance", () => {
  it("reads what was kept, and anything else as System", () => {
    expect(parseLook({ look: "dark" })).toBe("dark");
    expect(parseLook({ look: "light" })).toBe("light");
    expect(parseLook({ look: "sepia" })).toBe("system");
    expect(parseLook(null)).toBe("system");
    expect(LOOKS.map((l) => l.label)).toEqual(["System", "Light", "Dark"]);
  });

  it("sets the app's style and keeps the choice; System hands it back to iOS", () => {
    setLook("dark");
    setLook("system");
    expect(schemes).toEqual(["dark", "unspecified"]);
    expect(writes).toEqual(['{"look":"dark"}', '{"look":"system"}']);
  });
});
