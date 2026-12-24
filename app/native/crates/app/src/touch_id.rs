//! The Mac's own check that its owner is there, before a value of the vault is shown or copied, as today's app asks for
//! it (Electron's `promptTouchID`): a finger, or the password of the Mac's user where Touch ID can't be used or isn't
//! there. Nothing else stands in for it, and only a clear yes is one: an error or no answer in time shows nothing.
#![allow(unsafe_code)]

use std::sync::mpsc::channel;
use std::time::Duration;

use link::calls::vault::Checked;
use rune_objc::runtime::{AnyObject, BOOL, NSInteger, from_objc_bool};
use rune_objc::{NSString, RcBlock, Retained, autoreleasepool, lookup_class, msg_send};

/// How long a question waits; the system gives up on its own sooner.
const WAITS: Duration = Duration::from_secs(180);
/// `LAPolicyDeviceOwnerAuthentication`: Touch ID, then the password.
const OWNER: NSInteger = 2;

#[link(name = "LocalAuthentication", kind = "framework")]
unsafe extern "C" {}

/// `what` as "copy Amazon's password". Waits for the answer, so it runs away from the window's thread.
pub fn ask(what: &str) -> Checked {
    autoreleasepool(|| context().map_or(Checked::Cant(CANT), |context| owner(&context, what)))
}

/// What asks for the Mac's owner.
fn context() -> Option<Retained<AnyObject>> {
    let class = lookup_class(c"LAContext")?;
    // SAFETY: `+new` gives an object that is ours.
    unsafe { Retained::from_retained(msg_send![class, new]) }
}

fn owner(context: &AnyObject, what: &str) -> Checked {
    let (tell, answer) = channel();
    let reply = RcBlock::new(move |ok: BOOL, error: *mut AnyObject| {
        // SAFETY: the system's `NSError`, or nothing, which lives as long as this call.
        let code: NSInteger = match error.is_null() {
            true => 0,
            false => unsafe { msg_send![error, code] },
        };
        let _ = tell.send((from_objc_bool(ok), code));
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
    let said = answer.recv_timeout(WAITS);
    // SAFETY: as above; this takes a question still open off the screen.
    unsafe {
        let _: () = msg_send![context, invalidate];
    }
    // No answer in time is no.
    said.map_or(Checked::No, |(ok, code)| read(ok, code))
}

const CANT: &str = "Your Mac couldn't confirm it's you. Try again.";

/// The answer and its `LAError`.
fn read(ok: bool, code: NSInteger) -> Checked {
    match (ok, code) {
        (true, _) => Checked::Yes,
        // Cancelled by the person, by the system (another dialog, the app hidden) or by this app.
        (false, -2 | -4 | -9) => Checked::No,
        (false, -5) => Checked::Cant(
            "Your Mac couldn't confirm it's you: this account has no password. Set one in System Settings, then try \
             again.",
        ),
        (false, _) => Checked::Cant(CANT),
    }
}

#[test]
fn only_a_clear_yes_is_one_and_what_stands_in_the_way_is_said() {
    assert_eq!(read(true, 0), Checked::Yes);
    for cancelled in [-2, -4, -9] {
        assert_eq!(read(false, cancelled), Checked::No);
    }
    // A wrong password, none set, no way to ask in this session, and nothing said.
    for cant in [-1, -5, -1004, 0] {
        assert!(matches!(read(false, cant), Checked::Cant(_)));
    }
}

/// Without its framework no Mac could be asked.
#[test]
fn the_framework_is_there() {
    assert!(lookup_class(c"LAContext").is_some());
}
