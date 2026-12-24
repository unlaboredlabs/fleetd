//! Touch ID before a value of the vault is shown or copied, as today's app asks for it (Electron's `promptTouchID`): a
//! finger, or the password of the Mac's user where the finger fails. A Mac without it asks with a dialog of the
//! system's own. Only a clear yes is one: an error, a dialog that can't be shown or no answer in time shows nothing.
#![allow(unsafe_code)]

use std::ffi::{c_double, c_long, c_ulong, c_void};
use std::ptr::null;
use std::sync::mpsc::channel;
use std::time::Duration;

use link::calls::vault::Checked;
use rune_objc::runtime::{AnyObject, BOOL, NSInteger, from_objc_bool};
use rune_objc::{NSString, RcBlock, Retained, autoreleasepool, lookup_class, msg_send};
use ui::screens::vault::question;

/// How long a question waits; the system gives up on its own sooner.
const WAITS: Duration = Duration::from_secs(180);
/// `LAPolicyDeviceOwnerAuthenticationWithBiometrics`: whether this Mac has Touch ID and a finger to know.
const BIOMETRICS: NSInteger = 1;
/// `LAPolicyDeviceOwnerAuthentication`: Touch ID, then the password.
const OWNER: NSInteger = 2;
/// `LAErrorBiometryLockout`: too many wrong fingers, and only the password helps.
const LOCKED_OUT: NSInteger = -8;

#[link(name = "LocalAuthentication", kind = "framework")]
unsafe extern "C" {}

#[link(name = "CoreFoundation", kind = "framework")]
unsafe extern "C-unwind" {
    fn CFUserNotificationDisplayAlert(
        timeout: c_double,
        flags: c_ulong,
        icon: *const c_void,
        sound: *const c_void,
        localization: *const c_void,
        header: *const c_void,
        message: *const c_void,
        default: *const c_void,
        alternate: *const c_void,
        other: *const c_void,
        answer: *mut c_ulong,
    ) -> i32;
}

/// `what` as "copy Amazon's password". Waits for the answer, so it runs away from the window's thread.
pub fn ask(what: &str) -> Checked {
    autoreleasepool(|| match context() {
        Some(context) => finger(&context, what),
        None => dialog(what),
    })
}

/// What asks for a finger, where this Mac has Touch ID set up.
fn context() -> Option<Retained<AnyObject>> {
    let class = lookup_class(c"LAContext")?;
    let mut error: *mut AnyObject = std::ptr::null_mut();
    // SAFETY: `+new` gives an object that is ours; `canEvaluatePolicy:error:` writes an autoreleased `NSError` or
    // nothing, which is read before the pool of `ask` is drained.
    unsafe {
        let context: Retained<AnyObject> = Retained::from_retained(msg_send![class, new])?;
        let can: BOOL =
            msg_send![context.as_ptr(), canEvaluatePolicy: BIOMETRICS, error: &raw mut error];
        let code: NSInteger = if error.is_null() {
            0
        } else {
            msg_send![error, code]
        };
        asks_finger(from_objc_bool(can), code).then_some(context)
    }
}

/// After too many wrong fingers Touch ID is off until the password is typed, and it asks for that itself. A dialog
/// with a button would be the easier way in just then.
fn asks_finger(can: bool, code: NSInteger) -> bool {
    can || code == LOCKED_OUT
}

fn finger(context: &AnyObject, what: &str) -> Checked {
    let (tell, answer) = channel();
    let reply = RcBlock::new(move |ok: BOOL, _error: *mut AnyObject| {
        let _ = tell.send(from_objc_bool(ok));
    });
    let reason = NSString::from_str(what);
    let context = std::ptr::from_ref(context).cast_mut();
    // SAFETY: `context`, `reason` and `reply` live until the answer or `invalidate`, and the context copies the block.
    // The reply comes on a thread of the system's and only sends.
    unsafe {
        let _: () = msg_send![
            context,
            evaluatePolicy: OWNER,
            localizedReason: reason.as_objc_ptr(),
            reply: reply.as_raw()
        ];
    }
    let yes = answer.recv_timeout(WAITS) == Ok(true);
    // SAFETY: as above; this takes a question still open off the screen.
    unsafe {
        let _: () = msg_send![context, invalidate];
    }
    if yes { Checked::Yes } else { Checked::No }
}

/// Drawn by the system, not by this app, so it needs no window and no particular thread.
fn dialog(what: &str) -> Checked {
    let it = question(what);
    let [title, more, verb, cancel] =
        [&it.title, it.more, it.verb, "Cancel"].map(NSString::from_str);
    let of = |words: &NSString| words.as_objc_ptr().cast::<c_void>();
    let mut answer: c_ulong = NOTHING;
    // SAFETY: the strings outlive the call, an `NSString` is a `CFString`, and `answer` is ours.
    let failed = unsafe {
        CFUserNotificationDisplayAlert(
            WAITS.as_secs_f64(),
            0,
            null(),
            null(),
            null(),
            of(&title),
            of(&more),
            of(&verb),
            of(&cancel),
            null(),
            &raw mut answer,
        )
    };
    said(c_long::from(failed), answer)
}

/// `kCFUserNotificationCancelResponse`, which an answer that never came is too.
const NOTHING: c_ulong = 3;

/// The first button is 0, in the lowest two bits.
fn said(failed: c_long, answer: c_ulong) -> Checked {
    match (failed, answer & 3) {
        (0, 0) => Checked::Yes,
        (0, _) => Checked::No,
        _ => Checked::Cant(
            "fleetd needs your Mac's own dialog to ask you first, and it couldn't open it. Try again.",
        ),
    }
}

#[test]
fn only_a_clear_yes_is_one() {
    assert_eq!(said(0, 0), Checked::Yes);
    for no in [1, 2, NOTHING] {
        assert_eq!(said(0, no), Checked::No);
    }
    assert!(matches!(said(-1, 0), Checked::Cant(_)));
}

#[test]
fn a_locked_finger_asks_for_the_password_and_no_finger_for_the_dialog() {
    assert!(asks_finger(true, 0));
    assert!(asks_finger(false, LOCKED_OUT));
    // Not enrolled, not available, no password set.
    for code in [-7, -6, -5, 0] {
        assert!(!asks_finger(false, code));
    }
}

/// Without its framework every Mac would look like one without Touch ID.
#[test]
fn the_framework_is_there() {
    assert!(lookup_class(c"LAContext").is_some());
}
