// The answer pages' script (page.css): a copy button on each block of commands, and the footer's Light or Dark.
"use strict";
(() => {
  const icon = '<svg class="i-copy" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5.5" y="5.5" width="8" height="8" rx="2"/><path d="M10.5 3.2A1.7 1.7 0 0 0 9 2.5H4.2a1.7 1.7 0 0 0-1.7 1.7V9c0 .6.3 1.2.8 1.5"/></svg><svg class="i-done" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 8.5l3 3 6-7"/></svg>';
  const said = document.createElement("span");
  said.className = "sr";
  said.setAttribute("role", "status");
  document.body.append(said);
  for (const block of document.querySelectorAll(".code")) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "copy";
    button.title = "Copy";
    button.setAttribute("aria-label", block.dataset.copy ?? "Copy");
    button.innerHTML = icon;
    button.dataset.code = block.querySelector("pre").textContent.trim(); // visit.js counts a copied install command by it
    let back;
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(button.dataset.code);
      } catch {
        return;
      }
      button.classList.add("done");
      said.textContent = "Copied";
      clearTimeout(back);
      back = setTimeout(() => { button.classList.remove("done"); said.textContent = ""; }, 1600);
    });
    block.append(button);
  }

  // The footer's icon is the other theme; a press stores it. Applied again now that the pictures are parsed.
  const theme = document.getElementById("theme");
  const show = () => {
    const other = fleetdTheme.get() === "light" ? "Dark theme" : "Light theme";
    theme.setAttribute("aria-label", other);
    theme.title = other;
  };
  theme.addEventListener("click", () => { fleetdTheme.set(fleetdTheme.get() === "light" ? "dark" : "light"); show(); });
  addEventListener("storage", (e) => { if (e.key === "starlight-theme") { fleetdTheme.apply(); show(); } });
  fleetdTheme.apply();
  show();
})();
