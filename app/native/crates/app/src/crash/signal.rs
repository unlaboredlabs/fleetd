//! A crash outside Rust: a graphics driver, a system library, a full stack. The handler runs in the middle of
//! whatever broke, so it takes no lock, allocates nothing and only writes to a file it opens itself; the next start
//! turns that file into an entry of the log. Then the system's own handling goes on as if this weren't here.
#![allow(unsafe_code)]

use std::cell::UnsafeCell;
use std::ffi::{CStr, CString, c_int, c_void};
use std::mem::{MaybeUninit, zeroed};
use std::os::unix::ffi::OsStrExt;
use std::path::Path;
use std::ptr::{null, null_mut};
use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

const SIGNALS: [c_int; 6] = [
    libc::SIGSEGV,
    libc::SIGBUS,
    libc::SIGILL,
    libc::SIGFPE,
    libc::SIGABRT,
    libc::SIGTRAP,
];
const FRAMES: usize = 48;
/// The first line of a record: what follows is `name value` lines.
pub const HEAD: &str = "fleetd-native crash 1\n";

/// Where a crash of this process is written; made at start, as the handler can't.
static FILE: OnceLock<CString> = OnceLock::new();
static BUSY: AtomicBool = AtomicBool::new(false);
/// A panic is written down already; the abort that ends it isn't a second crash.
pub static WRITTEN: AtomicBool = AtomicBool::new(false);

struct Shared<T>(UnsafeCell<T>);
// SAFETY: `BUSY` lets one thread, once, into the handler, the only user of these.
unsafe impl<T> Sync for Shared<T> {}
static STACK: Shared<[usize; FRAMES]> = Shared(UnsafeCell::new([0; FRAMES]));

pub fn install(file: &Path) {
    let Ok(path) = CString::new(file.as_os_str().as_bytes()) else {
        return;
    };
    if FILE.set(path).is_err() {
        return;
    }
    // The first walk loads the unwinder, which the handler must not.
    trace(&mut [0; 4]);
    // SAFETY: plain calls into libc with memory that lives as long as the process.
    unsafe {
        // The main thread's own spare stack: Rust's is too small to walk a stack on.
        let size = 128 * 1024;
        let stack = libc::stack_t {
            ss_sp: Box::leak(vec![0u8; size].into_boxed_slice())
                .as_mut_ptr()
                .cast(),
            ss_flags: 0,
            ss_size: size,
        };
        libc::sigaltstack(&stack, null_mut());
        let mut action: libc::sigaction = zeroed();
        action.sa_sigaction = handler as *const () as usize;
        action.sa_flags = libc::SA_SIGINFO | libc::SA_ONSTACK;
        libc::sigfillset(&mut action.sa_mask);
        for signal in SIGNALS {
            libc::sigaction(signal, &action, null_mut());
        }
    }
}

/// The addresses of the calls that led here.
pub fn trace(into: &mut [usize]) -> usize {
    // SAFETY: `usize` and a pointer are the same bytes, and the length is the slice's.
    unsafe { libc::backtrace(into.as_mut_ptr().cast(), into.len() as c_int) as usize }
}

/// `libvulkan_radeon.so+0x1f3a0 name+0x10`: the module's own offset, as a release has no names of its own.
pub fn describe(address: usize, mut write: impl FnMut(&[u8])) {
    let mut info = MaybeUninit::<libc::Dl_info>::zeroed();
    // SAFETY: dladdr fills `info` or returns 0; its strings belong to loaded modules.
    let info = unsafe {
        if libc::dladdr(address as *const c_void, info.as_mut_ptr()) == 0 {
            write(b"unknown+");
            return hex(address, write);
        }
        info.assume_init()
    };
    let name = |s: *const std::ffi::c_char| {
        // SAFETY: as above, and checked for null.
        (!s.is_null()).then(|| unsafe { CStr::from_ptr(s) }.to_bytes())
    };
    let module = name(info.dli_fname).unwrap_or(b"unknown");
    write(module.rsplit(|b| *b == b'/').next().unwrap_or(module));
    write(b"+");
    hex(address.wrapping_sub(info.dli_fbase as usize), &mut write);
    if let Some(symbol) = name(info.dli_sname) {
        write(b" ");
        write(symbol);
        write(b"+");
        hex(address.wrapping_sub(info.dli_saddr as usize), write);
    }
}

fn hex(n: usize, mut write: impl FnMut(&[u8])) {
    write(b"0x");
    digits(n as u64, 16, write);
}

fn digits(mut n: u64, base: u64, mut write: impl FnMut(&[u8])) {
    let mut buffer = [0u8; 20];
    let mut at = buffer.len();
    loop {
        at -= 1;
        buffer[at] = b"0123456789abcdef"[(n % base) as usize];
        n /= base;
        if n == 0 {
            return write(&buffer[at..]);
        }
    }
}

/// Where the thread was: the instruction, the stack pointer, the frame pointer.
#[allow(unused_variables)]
unsafe fn place(context: *mut c_void) -> (usize, usize, usize) {
    // SAFETY: the kernel hands an SA_SIGINFO handler a ucontext_t.
    unsafe {
        let context = &*context.cast::<libc::ucontext_t>();
        #[cfg(all(target_os = "linux", target_arch = "x86_64"))]
        {
            let r = &context.uc_mcontext.gregs;
            let r = |i: c_int| r[i as usize] as usize;
            (r(libc::REG_RIP), r(libc::REG_RSP), r(libc::REG_RBP))
        }
        #[cfg(all(target_os = "linux", target_arch = "aarch64"))]
        {
            let m = &context.uc_mcontext;
            (m.pc as usize, m.sp as usize, m.regs[29] as usize)
        }
        #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
        {
            let s = &(*context.uc_mcontext).__ss;
            (s.__pc as usize, s.__sp as usize, s.__fp as usize)
        }
        #[cfg(all(target_os = "macos", target_arch = "x86_64"))]
        {
            let s = &(*context.uc_mcontext).__ss;
            (s.__rip as usize, s.__rsp as usize, s.__rbp as usize)
        }
    }
}

/// On Apple's chips a function that calls no other keeps its caller only here.
#[cfg(target_os = "macos")]
#[allow(unused_variables)]
unsafe fn caller(context: *mut c_void) -> usize {
    #[cfg(target_arch = "aarch64")]
    // SAFETY: as in `place`.
    return unsafe {
        (*(*context.cast::<libc::ucontext_t>()).uc_mcontext)
            .__ss
            .__lr as usize
    };
    #[cfg(not(target_arch = "aarch64"))]
    0
}

/// macOS's own walk refuses a handler that runs on a spare stack. Every frame there starts with where the one before
/// it is, and with the address it returns to.
#[cfg(target_os = "macos")]
unsafe fn climb(caller: usize, sp: usize, mut fp: usize, into: &mut [usize]) -> usize {
    // A system library signs its return addresses, in the bits no address has.
    let plain = |address: usize| address & 0x7fff_ffff_ffff;
    // SAFETY: a thread's bounds are its own, and nothing outside what it uses of them is read.
    unsafe {
        let me = libc::pthread_self();
        let top = libc::pthread_get_stackaddr_np(me) as usize;
        if sp < top.saturating_sub(libc::pthread_get_stacksize_np(me)) {
            fp = 0;
        }
        let mut count = 0;
        if caller != 0 {
            into[0] = plain(caller);
            count = 1;
        }
        let mut last = sp;
        while count < into.len() && fp >= last && fp < top - 16 && fp.is_multiple_of(8) {
            let [before, back] = *(fp as *const [usize; 2]);
            if back == 0 {
                break;
            }
            // The caller again, when it had made calls of its own.
            if count != 1 || into[0] != plain(back) {
                into[count] = plain(back);
                count += 1;
            }
            last = fp + 16;
            fp = before;
        }
        count
    }
}

extern "C" fn handler(signal: c_int, info: *mut libc::siginfo_t, context: *mut c_void) {
    if BUSY.swap(true, Ordering::SeqCst) {
        // Another thread broke too: the first one's record is the one that says why, and it ends the process.
        loop {
            // SAFETY: always safe to call.
            unsafe { libc::pause() };
        }
    }
    if !WRITTEN.load(Ordering::SeqCst) {
        // SAFETY: `info` and `context` are the kernel's.
        unsafe { record(signal, info, context) };
    }
    // SAFETY: the system's own handling: its crash report, the exit status, a core file.
    unsafe {
        libc::signal(signal, libc::SIG_DFL);
        libc::raise(signal);
    }
}

unsafe fn record(signal: c_int, info: *mut libc::siginfo_t, context: *mut c_void) {
    let Some(file) = FILE.get() else { return };
    // SAFETY: only calls a handler may make, but for the walk at the end: `alarm` ends that if it hangs on a lock the
    // broken code holds, and all that matters most is written before it.
    unsafe {
        let fd = libc::open(
            file.as_ptr(),
            libc::O_WRONLY | libc::O_CREAT | libc::O_TRUNC | libc::O_CLOEXEC,
            0o600 as libc::c_uint,
        );
        if fd < 0 {
            return;
        }
        let write = |bytes: &[u8]| {
            libc::write(fd, bytes.as_ptr().cast(), bytes.len());
        };
        let number = |name: &[u8], n: u64| {
            write(name);
            digits(n, 10, write);
            write(b"\n");
        };
        write(HEAD.as_bytes());
        number(b"time ", libc::time(null_mut()).max(0) as u64);
        number(b"signal ", signal as u64);
        let code = (*info).si_code;
        // Sent by a program (or by `abort`), not by a fault: there is no address.
        let fault = code > 0 && signal != libc::SIGABRT;
        let (pc, sp, fp) = place(context);
        if fault {
            #[cfg(target_os = "linux")]
            let address = (*info).si_addr() as usize;
            #[cfg(target_os = "macos")]
            let address = (*info).si_addr as usize;
            number(b"code ", code as u64);
            write(b"address ");
            hex(address, write);
            write(b"\n");
            // At the stack's own end: a call too many, not a wild pointer.
            if matches!(signal, libc::SIGSEGV | libc::SIGBUS) && address.abs_diff(sp) < 64 * 1024 {
                write(b"stack full\n");
            }
        }
        let mut name = [0u8; 64];
        #[cfg(target_os = "linux")]
        libc::prctl(libc::PR_GET_NAME, name.as_mut_ptr());
        #[cfg(target_os = "macos")]
        libc::pthread_getname_np(libc::pthread_self(), name.as_mut_ptr().cast(), name.len());
        write(b"thread ");
        write(CStr::from_bytes_until_nul(&name).map_or(b"", CStr::to_bytes));
        write(b"\n");

        libc::signal(libc::SIGALRM, libc::SIG_DFL);
        let mut only: libc::sigset_t = zeroed();
        libc::sigemptyset(&mut only);
        libc::sigaddset(&mut only, libc::SIGALRM);
        libc::pthread_sigmask(libc::SIG_UNBLOCK, &only, null_mut());
        libc::alarm(5);
        let frame = |address: usize| {
            write(b"frame ");
            describe(address, write);
            write(b"\n");
        };
        frame(pc);
        let stack = &mut *STACK.0.get();
        #[cfg(target_os = "macos")]
        let count = climb(caller(context), sp, fp, stack);
        #[cfg(target_os = "linux")]
        let count = {
            let _ = fp;
            trace(stack)
        };
        // From the handler's own frames up: what broke comes after the one the signal hit.
        let from = stack[..count]
            .iter()
            .position(|a| *a == pc)
            .map_or(0, |at| at + 1);
        // Straight into nothing: the call that jumped there is on top of its stack.
        #[cfg(target_arch = "x86_64")]
        if from == 0 && pc < 4096 && sp != 0 {
            frame(*(sp as *const usize));
        }
        stack[from..count].iter().for_each(|a| frame(*a));
        write(b"end\n");
        libc::alarm(0);
        libc::close(fd);
    }
}

/// Whether the process that left a record still runs.
pub fn runs(pid: i32) -> bool {
    // SAFETY: signal 0 only asks.
    unsafe { libc::kill(pid, 0) == 0 }
}

/// Breaks the program in a system library, to see that it is written down (`crash::provoke`).
pub fn break_library() {
    // SAFETY: it isn't, on purpose.
    unsafe {
        let nothing = std::hint::black_box(null::<std::ffi::c_char>());
        std::hint::black_box(libc::strlen(nothing.wrapping_add(16)));
    }
}
