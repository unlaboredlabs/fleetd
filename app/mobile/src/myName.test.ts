import { describe, expect, it } from "vitest";
import { NameField, type NameEdit, type NameSaved } from "./myName";

const SAVED = "Sam Rivera";

/** A field on a hub that answers each save when the test says so; by default it keeps the name, trimmed. */
const rig = (saved = SAVED) => {
  const sent: string[] = [];
  const shown: NameEdit[] = [];
  const lost: string[] = [];
  const answers: Array<(r?: NameSaved) => Promise<void>> = [];
  const field = new NameField(saved, {
    save: (name) => {
      sent.push(name);
      return new Promise<NameSaved>((resolve) =>
        answers.push(async (r = { ok: true, name: name.trim() }) => {
          resolve(r);
          await Promise.resolve();
        }),
      );
    },
    show: (edit) => shown.push(edit),
    lost: (error) => lost.push(error),
  });
  return { field, sent, shown, lost, answer: (r?: NameSaved) => answers.shift()?.(r) };
};

describe("The field, as the screen drives it", () => {

  it("saves what was typed when the screen goes away with the field never left: Back, with the keyboard still up", async () => {
    const { field, sent, shown, lost, answer } = rig();
    field.typed("Samuel Rivera");
    const drawn = shown.length;
    field.gone();
    expect(sent).toEqual(["Samuel Rivera"]);
    await answer();
    // Nothing is drawn on a screen that is gone, and a name the hub kept needs no word.
    expect(shown.length).toBe(drawn);
    expect(lost).toEqual([]);
  });
});
