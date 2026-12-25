// @vitest-environment happy-dom
// What holds a reload back (the web page's new build, the desktop app's quiet install), with no editor of its own
// saying so: an open dialog, or a field the person typed into that still holds text.
import { afterEach, expect, it } from "vitest";
import { heldOnReload } from "./held";

afterEach(() => {
  document.body.innerHTML = "";
});

/** Types `text` into `el` as the person would: its value, then the page's input event. */
const type = (el: HTMLInputElement | HTMLTextAreaElement, text: string): void => {
  el.value = text;
  el.dispatchEvent(new Event("input", { bubbles: true }));
};

const add = (html: string): Element => {
  const host = document.createElement("div");
  host.innerHTML = html;
  document.body.appendChild(host);
  return host.firstElementChild as Element;
};

it("holds while a field typed into still has text, and lets go once it's empty, submitted or gone", () => {
  const editor = add("<textarea></textarea>") as HTMLTextAreaElement;
  editor.value = "What the hub had";
  expect(heldOnReload(), "filled by the page, never typed into").toBe(false);
  type(editor, "Always answer in French.");
  expect(heldOnReload(), "typed, not saved").toBe(true);
  type(editor, "  ");
  expect(heldOnReload(), "emptied").toBe(false);

  type(editor, "Again.");
  editor.remove();
  expect(heldOnReload(), "its editor closed").toBe(false);

  const form = add("<form><input name='v'></form>") as HTMLFormElement;
  const field = form.querySelector("input") as HTMLInputElement;
  type(field, "postgres://localhost/app");
  expect(heldOnReload()).toBe(true);
  form.dispatchEvent(new Event("submit", { bubbles: true }));
  expect(heldOnReload(), "submitted").toBe(false);
});

it("holds while the page's file window is up, until a file is picked or it is cancelled", () => {
  const input = add("<input type='file' hidden>") as HTMLInputElement;
  for (const answer of ["change", "cancel"]) {
    input.click();
    expect(heldOnReload(), "up").toBe(true);
    input.dispatchEvent(new Event(answer, { bubbles: true }));
    expect(heldOnReload(), answer).toBe(false);
  }
});
