#!/usr/bin/env python3
"""The notices of everything in the program, for the package: licences.py <machine's Rust target> > licences.txt

The crates come from Cargo's own list for that target, build tools left out; crates with the same words share them.
"""
import json
import pathlib
import subprocess
import sys

root = pathlib.Path(__file__).resolve().parent.parent
listed = subprocess.run(
    ["cargo", "metadata", "--locked", "--format-version=1", f"--filter-platform={sys.argv[1]}"],
    cwd=root, check=True, stdout=subprocess.PIPE,
).stdout
data = json.loads(listed)
packages = {p["id"]: p for p in data["packages"]}
nodes = {n["id"]: n for n in data["resolve"]["nodes"]}
app = next(i for i, p in packages.items() if p["name"] == "fleetd-native")
seen, todo = set(), [app]
while todo:
    at = todo.pop()
    if at in seen:
        continue
    seen.add(at)
    todo += [d["pkg"] for d in nodes[at]["deps"] if any(k["kind"] is None for k in d["dep_kinds"])]

texts, missing = {}, []
for i in sorted(seen, key=lambda i: packages[i]["name"]):
    p = packages[i]
    folder = pathlib.Path(p["manifest_path"]).parent
    # Without a source it is a folder here: ours, or Rune's (rune.sh).
    if p["source"] is None and root / ".rune" not in folder.parents:
        continue
    # A crate of a repository of many keeps its licence at the top of it.
    for place in (folder, folder.parent, folder.parent.parent):
        files = sorted(f for f in place.iterdir() if f.is_file() and f.name.upper().startswith(("LICENSE", "LICENCE", "COPYING", "NOTICE")))
        # Of a choice, the first that is MIT is enough.
        mit = [f for f in files if "MIT" in f.name.upper()]
        if mit and "MIT" in (p["license"] or "") and " AND " not in (p["license"] or ""):
            files = mit[:1]
        if files or place == folder and (p["source"] or "").startswith("registry"):
            break
    # What it carries of others' (fonts, tables) has words of its own beside it.
    if (folder / "assets").is_dir():
        files += sorted(f for f in (folder / "assets").iterdir() if "LICEN" in f.name.upper())
    text = "\n".join(f.read_text(errors="replace").strip() for f in files)
    if not text:
        missing.append(f"{p['name']} {p['version']}: {p['license']}")
        continue
    texts.setdefault(text, []).append(f"{p['name']} {p['version']}")

print("fleetd native is made with these, each under the words below its name.\n")
for text, names in texts.items():
    print("=" * 80, "\n".join(names), "-" * 80, text, "", sep="\n")
if missing:
    print("=" * 80, "Without a text of their own:", *missing, sep="\n")
