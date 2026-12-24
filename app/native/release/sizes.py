#!/usr/bin/env python3
"""What each megabyte of a download is, as Markdown: sizes.py <version> <folder that build.sh and linux.sh or macos.sh filled>

The download's parts are weighed as they are packed. The program's are weighed unpacked, by the names in its symbols
file: every address belongs to the last name before it, and a name to the crate it was written in (a generic function
to the one that has its body), so what Rust's own library does for a crate counts as the library's.
"""
import bisect
import collections
import gzip
import pathlib
import re
import subprocess
import sys
import tempfile

version, out = sys.argv[1], pathlib.Path(sys.argv[2])
machine = (out / "machine").read_text().strip()
name = f"fleetd-native-{version}-{machine}"
mac = machine.startswith("macos")


def run(*args):
    return subprocess.run([str(a) for a in args], check=True, stdout=subprocess.PIPE).stdout


def packed(data):
    """As both packers do it, nearly: xz here, zstd at its hardest in an AppImage."""
    return len(subprocess.run(["zstd", "-22", "--ultra", "-c", "-q"] if not mac else ["/usr/bin/tar", "--options", "xz:compression-level=9", "-cJf", "-", "-T", "/dev/null"], input=data, check=True, stdout=subprocess.PIPE).stdout)


def show(title, rows, total):
    print(f"\n**{title}**\n\n| Part | KB | Share |\n| --- | ---: | ---: |")
    for part, size in rows:
        print(f"| {part} | {size / 1000:,.0f} | {size / total:.0%} |")


print(f"### fleetd native {version}, {machine}\n\n| File | Size |\n| --- | ---: |")
for file in sorted(out.glob(f"{name}*")):
    if ".symbols." not in file.name:
        print(f"| {file.name} | {file.stat().st_size / 1e6:.2f} MB |")

program = (out / "fleetd-native").read_bytes()
if not mac:
    whole = (out / f"{name}.AppImage").stat().st_size
    runtime = next(out.glob("runtime-*"), None)
    parts = [("The program", packed(program)), ("Icon", (pathlib.Path(__file__).parent / "icon.png").stat().st_size), ("Licences", packed((out / "licences.txt").read_bytes()))]
    if runtime:
        parts.insert(1, ("AppImage's own start: it mounts the rest", runtime.stat().st_size))
    parts.append(("Folders, desktop file, packing", whole - sum(s for _, s in parts)))
    show("The AppImage, packed", parts, whole)
else:
    app = out / "fleetd native.app"
    files = [f for f in app.rglob("*") if f.is_file()]
    show("The app, unpacked", sorted(((str(f.relative_to(app / "Contents")), f.stat().st_size) for f in files), key=lambda r: -r[1]), sum(f.stat().st_size for f in files))

with tempfile.TemporaryDirectory() as tmp:
    full = pathlib.Path(tmp) / "program"
    full.write_bytes(gzip.decompress((out / f"{name}.symbols.gz").read_bytes()))
    names = []
    for line in run("nm", "-n", full).decode(errors="replace").splitlines():
        at, kind, symbol = (line.split(" ", 2) + ["", ""])[:3]
        if at.strip() and kind in "tTdDrRsSwWVv" and symbol:
            names.append((int(at, 16), symbol))
    sections = []
    if mac:
        section = None
        for line in run("otool", "-l", full).decode().splitlines():
            word, _, value = line.strip().partition(" ")
            if word == "sectname":
                section = value.strip()
            elif word == "addr" and section:
                start = int(value, 16)
            elif word == "size" and section:
                sections.append((section, start, int(value, 16)))
                section = None
    else:
        for line in run("readelf", "-SW", full).decode().splitlines():
            m = re.match(r"\s*\[\s*\d+\]\s+(\S+)\s+(PROGBITS|RELA|X86_64_UNWIND|INIT_ARRAY|DYNSYM|STRTAB)\s+(\w+)\s+\w+\s+(\w+)\s+\w+\s+(\w*A\w*)", line)
            if m:
                sections.append((m[1], int(m[3], 16), int(m[4], 16)))

GROUPS = [
    ("Rune", r"rune|procwatch"),
    ("fleetd: the window", r"ui$|fleetd_native$"),
    ("fleetd: the connection", r"link$"),
    ("Encryption (rustls, ring)", r"rustls|ring|webpki|untrusted|subtle|zeroize|x509|pem|security_framework|core_foundation"),
    ("Rust's library", r"std$|core$|alloc$|hashbrown|gimli|addr2line|miniz|rustc_demangle|memchr|compiler_builtins|object$"),
]


def crate(symbol):
    symbol = symbol.lstrip("_")
    found = re.match(r"(?:ZN|R)", symbol)
    if not found:
        # ring's C and assembly have its version in front of every name.
        return "ring" if "ring_core" in symbol else "c"
    # The first crate named in it: `<rune_el::El as core::fmt::Debug>::fmt` is rune_el's.
    if symbol.startswith("ZN"):
        length = re.match(r"\d+", symbol[2:])
        first = symbol[2 + length.end() :][: int(length[0])]
        inner = re.match(r"_?\$LT\$(?:\$RF\$|mut\$u20\$|dyn\$u20\$|\$u5b\$)*(\w+?)\.\.", first)
        return inner[1] if inner else first.split("..")[0].lstrip("_")
    crates = re.findall(r"C(?:s[0-9A-Za-z]*_)(\d+)_?([A-Za-z]\w*)", symbol)
    return crates[0][1][: int(crates[0][0])] if crates else "c"


starts = [a for a, _ in names]
code = [s for s in sections if s[0] in (".text", "__text")]
sizes = collections.Counter()
for _, start, size in code:
    lo, hi = bisect.bisect_left(starts, start), bisect.bisect_left(starts, start + size)
    for i in range(lo, hi):
        end = starts[i + 1] if i + 1 < hi else start + size
        c = crate(names[i][1])
        sizes[next((g for g, words in GROUPS if re.match(words, c)), "Other: " + c)] += end - starts[i]
rows = sorted(sizes.items(), key=lambda r: -r[1])
small = [r for r in rows if r[1] < 15_000]
rows = [r for r in rows if r[1] >= 15_000] + ([("Other code, each under 15 KB", sum(s for _, s in small))] if small else [])
read = {".rodata", "__const", "__cstring", "__literals", "__data_rel_ro", ".data.rel.ro"}
rows += [("Fixed data: tables, shaders, texts", sum(s[2] for s in sections if s[0] in read))]
rows += [("Where to unwind, relocations, the rest", len(program) - sum(s for _, s in rows))]
show(f"The program, {len(program) / 1e6:.2f} MB unpacked", rows, len(program))
