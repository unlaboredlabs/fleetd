// What the managed_hands_tools tests share: an install of 2,500 ignored files, and a computer with or without FUSE.
import { spyOn } from "bun:test";
import { Notices } from "../src/managed/hands/notices.ts";
import { CHECKOUTS_MOST } from "../src/shared/managed/parts.ts";
import { setup } from "./managed_hands_kit.ts";

export const install = `git init -q
echo node_modules/ > .gitignore
mkdir -p packages/a/node_modules/pkg
cd packages/a/node_modules/pkg
for i in $(seq 2500); do echo "$i" > f$i; done
cd ../../../..
echo lock > package-lock.json`;
export const last = "packages/a/node_modules/pkg/f999";
export const folder = "packages/a/node_modules";
export const remove = `rm -rf ${folder}`;
export const reinstall = `mkdir -p ${folder}/pkg; echo replacement > ${last}; echo new > ${folder}/new`;

// Exercise both transfer policies regardless of the mount used by the test runner.
export async function writer(fuse: boolean) {
  const watch = Notices.prototype.watch;
  using watches = spyOn(Notices.prototype, "watch").mockImplementation(function (this: Notices, ...args) {
    if (fuse) this.fuse.add(args[0]);
    else this.fuse.clear();
    return watch.apply(this, args);
  });
  return await setup({ workMost: CHECKOUTS_MOST, returnBytes: Infinity });
}
