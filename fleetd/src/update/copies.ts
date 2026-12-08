// Which fleetd binaries `fleetd update` replaces, and the one a shell would run instead of them. The installer
// (site/install.sh) puts the CLI at ~/.fleetd/bin/fleetd, linked from ~/.local/bin/fleetd; update replaces the binary
// it runs as and that one. Another `fleetd` earlier on PATH (an old copy in /usr/local/bin, say) isn't fleetd's to
// replace: update names it and the line that fixes it, so `fleetd` in a shell never stays old without a word.
import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join } from "node:path";

/** Where the installer puts the CLI. */
export const installerCopy = (home = homedir()) => join(home, ".fleetd", "bin", "fleetd");

/** `file`'s real path when it is an executable file, else undefined. */
export function executableAt(file: string): string | undefined {
  try {
    const real = realpathSync(file);
    if (!statSync(real).isFile()) return undefined;
    accessSync(real, constants.X_OK);
    return real;
  } catch {
    return undefined;
  }
}

/** The files update replaces: the installer's copy when there is one, then `exe` (the binary it runs as, a real path)
 * when that is another file. The first is the one a shell should run. */
export function copiesOf(exe: string, installer: string, resolve: (file: string) => string | undefined = executableAt): string[] {
  const own = resolve(installer);
  return own === undefined || own === exe ? [exe] : [own, exe];
}

/** The `fleetd` a shell with `path` runs when it is none of `copies` (real paths): a copy update didn't install, ahead
 * of them on PATH. Undefined when the shell runs one of them, or finds none. */
export function shadowing(path: string, copies: string[], resolve: (file: string) => string | undefined = executableAt): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (dir === "") continue;
    const file = join(dir, "fleetd");
    const real = resolve(file);
    if (real === undefined) continue;
    return copies.includes(real) ? undefined : file;
  }
  return undefined;
}

/** The command that makes `shadow` run `target`: a link over it, with sudo when this user can't write its directory. */
export function relinkLine(shadow: string, target: string): string {
  let writable = true;
  try {
    accessSync(dirname(shadow), constants.W_OK);
  } catch {
    writable = false;
  }
  return `${writable ? "" : "sudo "}ln -sf ${quoted(target)} ${quoted(shadow)}`;
}

const quoted = (path: string) => (/^[\w@%+=:,./-]+$/.test(path) ? path : `'${path.replaceAll("'", "'\\''")}'`);
