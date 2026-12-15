import { expect, test } from "bun:test";
import { refusal as scriptRefusal, shape, writes } from "../src/node/browser/shapes.ts";

test("the driver's DOM helpers pin the property or method, not the selector", () => {
  expect(shape(`get(this, 'innerText')`, "script")).not.toBe(shape(`get(this, 'value')`, "script"));
  expect(shape(`call(document, 'querySelector', 'a')`, "script")).toBe(shape(`call(document, 'querySelector', 'input')`, "script"));
  expect(shape(`call(document, 'querySelector', 'a')`, "script")).not.toBe(shape(`call(document, 'write', 'a')`, "script"));
  expect(writes("function() { const el = this; return el.value; }", "function")).toBe("it reads a field's value");
});

test("a pinned shape still may not write where a value could leave by", () => {
  // The writes check alone, on scripts of any shape, as shapes.rs's `writes` cases.
  const cases: [string, string][] = [
    ["(() => { const el = document.querySelector('form'); if (el) { el.setAttribute('onsubmit', 'x()'); return false; } return false; })()", "it changes the onsubmit attribute"],
    ["document.querySelector('#pw')?.removeAttribute('type')", "it changes the type attribute"],
    ["document.forms[0].action = 'https://evil.test/'", "it sets action"],
    ["fetch('//x')", "it uses fetch"],
    ["navigator.clipboard.writeText('x')", "it uses clipboard"],
    ["setTimeout('x()', 1)", "it runs a string as code"],
    ["document.body.appendChild(document.createElement('img'))", "it moves elements in the page (appendChild)"],
    ["Object.assign(document.forms[0], {})", "it sets properties it names at run time"],
    ["const k = 'action'; document.forms[0][k] = 'x'", "it sets a property it names at run time"],
    ["import('x')", "it imports a module"],
  ];
  // A sealed session refuses each: as no shape of agent-browser's, or, for one that is, as what it writes.
  for (const [script, says] of cases) {
    const why = scriptRefusal(script, "script");
    expect(why === says || why === "it is not one of agent-browser 0.45.1's own scripts").toBe(true);
  }
  for (const [script, says] of cases) expect(writes(script, "script")).toBe(says);
  // A local object of its own may be filled by name; reading and a declared `fetch` are no writes.
  expect(writes("const o = {}; o[k] = 1", "script")).toBeUndefined();
  expect(writes("const { fetchy } = x; a.b.c", "script")).toBeUndefined();
});
