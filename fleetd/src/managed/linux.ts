import { cc, dlopen, FFIType } from "bun:ffi";
import { closeSync, writeFileSync } from "node:fs";
import source from "./linux.c" with { type: "text" };

const { i32, u32, u64, ptr } = FFIType;

function load() {
  // The guest is bundled as one JS file. TinyCC needs a path, so give it the embedded
  // source through a private, anonymous file that goes away as soon as it has compiled.
  const { memfd_create } = dlopen("libc.so.6", { memfd_create: { args: [ptr, u32], returns: i32 } }).symbols;
  const fd = memfd_create(Buffer.from("linux.c\0"), 1 /* MFD_CLOEXEC */);
  if (fd < 0) throw new Error("couldn't open the source of the Linux calls");
  try {
    writeFileSync(fd, source);
    return cc({
      source: `/proc/self/fd/${fd}`,
      // The guest has the runtime library, without the libc.so linker script or archives.
      flags: "-nostdlib",
      library: ":libc.so.6",
      symbols: {
        open_beneath: { args: [i32, ptr, ptr, u64], returns: i32 },
        move: { args: [ptr, ptr, u32], returns: i32 },
        make_node: { args: [i32, ptr, u32, u64], returns: i32 },
        add_watch: { args: [i32, ptr, u32], returns: i32 },
        mount_fs: { args: [ptr, ptr, ptr, u64, ptr], returns: i32 },
        unmount_fs: { args: [ptr, i32], returns: i32 },
      },
    }).symbols;
  } finally {
    closeSync(fd);
  }
}

let symbols: ReturnType<typeof load> | undefined;
/** Linux calls that return -errno on failure. Load once, only on machines that use them. */
export const linux = () => (symbols ??= load());
