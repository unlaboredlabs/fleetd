//! A report that is a web page, shown in the window by the Mac's own web view and held apart there, as today's app
//! holds it in a frame (its main/artifactFrames.ts and main/security.ts).
//!
//! The view keeps nothing and can load nothing: its two pages (link: calls/files/web.rs) come from this file, at
//! addresses that nothing else answers, each with its policy; a list of rules of WebKit's refuses every other address
//! besides, and the view may reach no host at all; and no frame may leave for another. A link the person clicks opens
//! in the browser.
#![allow(unsafe_code)]

use std::cell::RefCell;
use std::ffi::{CStr, c_void};
use std::mem::transmute;
use std::ptr::null_mut;
use std::sync::OnceLock;

use link::calls::files::Framed;
use rune::NativeView;
use rune::raw_window_handle::{HasWindowHandle, RawWindowHandle};
use rune_objc::block::Block;
use rune_objc::foundation::{NSMutableDictionary, NSURL};
use rune_objc::runtime::{AnyObject, Class, Imp, NSInteger, NSUInteger, Sel, objc_getProtocol};
use rune_objc::{
    NO, NSString, RcBlock, Retained, YES, autoreleasepool, lookup_class, msg_send, register_once,
    sel,
};

#[link(name = "WebKit", kind = "framework")]
unsafe extern "C" {}

/// `WKNavigationActionPolicyAllow`; 0 refuses.
const ALLOW: NSInteger = 1;
/// `WKPermissionDecisionDeny`.
const DENY: NSInteger = 2;

/// What today's app refuses in its session: everything but the report's own pages and what stands inside them. The last
/// lets the outer page's ask for a window come as far as `another`, which makes none.
const RULES: &str = r#"[{"trigger":{"url-filter":".*"},"action":{"type":"block"}},
{"trigger":{"url-filter":"^fleetd-report:"},"action":{"type":"ignore-previous-rules"}},
{"trigger":{"url-filter":"^data:"},"action":{"type":"ignore-previous-rules"}},
{"trigger":{"url-filter":"^blob:"},"action":{"type":"ignore-previous-rules"}},
{"trigger":{"url-filter":"^https?:","resource-type":["popup"]},"action":{"type":"ignore-previous-rules"}}]"#;

struct Shown {
    /// What answers for it: an older view's asks find nothing.
    keeper: usize,
    framed: Framed,
    /// The rules are in place. Without them its pages aren't given out.
    ruled: bool,
}

thread_local! {
    /// One report is on show at a time.
    static SHOWN: RefCell<Option<Shown>> = const { RefCell::new(None) };
}

/// The slot that shows it; none where there is no web view, and the browser is asked then.
pub fn view(framed: Framed) -> Option<NativeView> {
    let slot = NativeView::new();
    let RawWindowHandle::AppKit(host) = slot.window_handle().ok()?.as_raw() else {
        return None;
    };
    // SAFETY: on the window's thread, as `NativeView` is backed only there, and `host` is its live `NSView`.
    let made = autoreleasepool(|| unsafe { open(host.ns_view.as_ptr().cast(), framed) });
    made.then_some(slot)
}

/// # Safety
/// On the main thread, with a live `NSView`.
unsafe fn open(host: *mut AnyObject, framed: Framed) -> bool {
    // SAFETY: each selector is WebKit's or AppKit's with the types of its header; what `new` and `init` give is owned
    // by a `Retained`, the rest lives in the caller's pool or in what holds it. The view keeps its configuration and
    // with it the keeper, which its delegates only point to.
    unsafe {
        let new = |name: &CStr| -> Option<Retained<AnyObject>> {
            Retained::from_retained(msg_send![lookup_class(name)?, new])
        };
        let all = (|| {
            Some((
                new(c"WKWebViewConfiguration")?,
                lookup_class(c"WKWebsiteDataStore")?,
                lookup_class(c"WKWebView")?,
            ))
        })();
        let Some((with, stores, views)) = all else {
            return false;
        };
        let Some(keeper): Option<Retained<AnyObject>> =
            Retained::from_retained(msg_send![keeper(), new])
        else {
            return false;
        };
        let store: *mut AnyObject = msg_send![stores, nonPersistentDataStore];
        let (): () = msg_send![with.as_ptr(), setWebsiteDataStore: store];
        let scheme = NSString::from_str(Framed::SCHEME);
        let (): () = msg_send![with.as_ptr(), setURLSchemeHandler: keeper.as_ptr(), forURLScheme: scheme.as_objc_ptr()];
        let may: *mut AnyObject = msg_send![with.as_ptr(), preferences];
        // Only the outer page can ask for one, for a link the person clicked in the report.
        let (): () = msg_send![may, setJavaScriptCanOpenWindowsAutomatically: YES];
        // The fence takes WebRTC away, which no policy sees; where WebKit lets it be turned off, it is off too.
        let off = sel!(_setPeerConnectionEnabled:);
        if msg_send![may, respondsToSelector: off] {
            let (): () = msg_send![may, _setPeerConnectionEnabled: NO];
        }
        // No host may be reached, by whatever way: before macOS 15.5 the rules aren't asked about a preconnect.
        let hosts = sel!(_setAllowedNetworkHosts:);
        if msg_send![with.as_ptr(), respondsToSelector: hosts] {
            let Some(none) = new(c"NSSet") else {
                return false;
            };
            let (): () = msg_send![with.as_ptr(), _setAllowedNetworkHosts: none.as_ptr()];
        }
        let view: *mut AnyObject = msg_send![views, alloc];
        let nowhere = rune_objc::core_graphics::CGRect::default();
        let view = msg_send![view, initWithFrame: nowhere, configuration: with.as_ptr()];
        let Some(view): Option<Retained<AnyObject>> = Retained::from_retained(view) else {
            return false;
        };
        let (): () = msg_send![view.as_ptr(), setNavigationDelegate: keeper.as_ptr()];
        let (): () = msg_send![view.as_ptr(), setUIDelegate: keeper.as_ptr()];
        // A hard press would load a link's page in a window of its own.
        let (): () = msg_send![view.as_ptr(), setAllowsLinkPreview: NO];
        let (): () = msg_send![host, addSubview: view.as_ptr()];
        let at = framed.address();
        let keeper = keeper.as_ptr() as usize;
        SHOWN.set(Some(Shown {
            keeper,
            framed,
            ruled: false,
        }));
        let Some(rules) = lookup_class(c"WKContentRuleListStore") else {
            return false;
        };
        let rules: *mut AnyObject = msg_send![rules, defaultStore];
        let then = RcBlock::new(move |list: *mut AnyObject, _error: *mut AnyObject| {
            if !list.is_null() {
                let has: *mut AnyObject = msg_send![view.as_ptr(), configuration];
                let has: *mut AnyObject = msg_send![has, userContentController];
                let (): () = msg_send![has, addContentRuleList: list];
                shown(keeper, |s| s.ruled = true);
            }
            load(&view, &at);
        });
        let (): () = msg_send![
            rules,
            compileContentRuleListForIdentifier: NSString::from_str("report").as_objc_ptr(),
            encodedContentRuleList: NSString::from_str(RULES).as_objc_ptr(),
            completionHandler: then.as_raw()
        ];
    }
    true
}

/// # Safety
/// On the main thread, with a live `WKWebView`.
unsafe fn load(view: &AnyObject, at: &str) {
    let (Some(at), Some(requests)) = (
        NSURL::with_string(&NSString::from_str(at)),
        lookup_class(c"NSURLRequest"),
    ) else {
        return;
    };
    // SAFETY: the request is autoreleased and the view keeps what it needs of it.
    unsafe {
        let ask: *mut AnyObject = msg_send![requests, requestWithURL: at.as_ptr()];
        let _: *mut AnyObject = msg_send![std::ptr::from_ref(view), loadRequest: ask];
    }
}

/// Runs over the report on show, when it is this keeper's.
fn shown<T>(keeper: usize, run: impl FnOnce(&mut Shown) -> T) -> Option<T> {
    SHOWN.with_borrow_mut(|s| s.as_mut().filter(|s| s.keeper == keeper).map(run))
}

/// What answers for the pages and says where a frame may go.
fn keeper() -> &'static Class {
    static KEEPER: OnceLock<&Class> = OnceLock::new();
    let object = lookup_class(c"NSObject").expect("every Mac has it");
    register_once(&KEEPER, object, c"FleetdReportKeeper", |b| {
        for name in [
            c"WKURLSchemeHandler",
            c"WKNavigationDelegate",
            c"WKUIDelegate",
        ] {
            // SAFETY: the name ends in a nul; a protocol, once found, stands for good.
            if let Some(protocol) = unsafe { objc_getProtocol(name.as_ptr()).as_ref() } {
                b.add_protocol(protocol);
            }
        }
        // SAFETY: each function has the arguments its protocol's header names, in the encoding beside it.
        unsafe {
            b.add_method(
                sel!(webView:startURLSchemeTask:),
                transmute::<
                    unsafe extern "C-unwind" fn(
                        *mut AnyObject,
                        Sel,
                        *mut AnyObject,
                        *mut AnyObject,
                    ),
                    Imp,
                >(start),
                c"v@:@@",
            );
            b.add_method(
                sel!(webView:stopURLSchemeTask:),
                transmute::<
                    unsafe extern "C-unwind" fn(
                        *mut AnyObject,
                        Sel,
                        *mut AnyObject,
                        *mut AnyObject,
                    ),
                    Imp,
                >(stop),
                c"v@:@@",
            );
            b.add_method(
                sel!(webView:decidePolicyForNavigationAction:decisionHandler:),
                transmute::<
                    unsafe extern "C-unwind" fn(
                        *mut AnyObject,
                        Sel,
                        *mut AnyObject,
                        *mut AnyObject,
                        *mut Says,
                    ),
                    Imp,
                >(goes),
                c"v@:@@@?",
            );
            b.add_method(
                sel!(webView:createWebViewWithConfiguration:forNavigationAction:windowFeatures:),
                transmute::<
                    unsafe extern "C-unwind" fn(
                        *mut AnyObject,
                        Sel,
                        *mut AnyObject,
                        *mut AnyObject,
                        *mut AnyObject,
                        *mut AnyObject,
                    ) -> *mut AnyObject,
                    Imp,
                >(another),
                c"@@:@@@@",
            );
            b.add_method(
                sel!(webView:requestMediaCapturePermissionForOrigin:initiatedByFrame:type:decisionHandler:),
                transmute::<
                    unsafe extern "C-unwind" fn(
                        *mut AnyObject,
                        Sel,
                        *mut AnyObject,
                        *mut AnyObject,
                        *mut AnyObject,
                        NSInteger,
                        *mut Says,
                    ),
                    Imp,
                >(records),
                c"v@:@@@q@?",
            );
        }
    })
}

/// A decision, as WebKit takes it.
type Says = Block<dyn Fn(NSInteger)>;

/// # Safety
/// `from` is a live `NSURLRequest`.
unsafe fn address(from: *mut AnyObject) -> String {
    // SAFETY: as above; `URL` lives as long as the request.
    unsafe {
        let url: *mut NSURL = msg_send![from, URL];
        url.as_ref()
            .and_then(NSURL::absolute_string)
            .map(|s| s.to_string())
            .unwrap_or_default()
    }
}

unsafe extern "C-unwind" fn start(
    this: *mut AnyObject,
    _: Sel,
    _: *mut AnyObject,
    task: *mut AnyObject,
) {
    // SAFETY: WebKit calls on the main thread with a live task, answered before this returns and so not stopped
    // meanwhile; what `alloc` gives is owned by a `Retained`.
    unsafe {
        let ask: *mut AnyObject = msg_send![task, request];
        let at = address(ask);
        let page = shown(this as usize, |s| {
            if s.ruled {
                return s.framed.answer(&at);
            }
            let says = "This report can’t be shown safely here. Close it and open it again.";
            Some((
                "default-src 'none'".into(),
                format!("<!doctype html><meta charset=utf-8><p>{says}"),
            ))
        });
        let (status, (policy, body)) = match page.flatten() {
            Some(page) => (200 as NSInteger, page),
            None => (404, ("default-src 'none'".into(), String::new())),
        };
        let fields = NSMutableDictionary::with_capacity(6);
        for (name, value) in [
            ("content-type", "text/html; charset=utf-8"),
            ("content-security-policy", &policy),
            ("x-content-type-options", "nosniff"),
            ("cache-control", "no-store"),
            ("referrer-policy", "no-referrer"),
            ("x-dns-prefetch-control", "off"),
        ] {
            let value = NSString::from_str(value);
            fields.set_object_for_str_key(&*value.as_objc_ptr(), &NSString::from_str(name));
        }
        let (Some(responses), Some(data)) =
            (lookup_class(c"NSHTTPURLResponse"), lookup_class(c"NSData"))
        else {
            return;
        };
        let url: *mut AnyObject = msg_send![ask, URL];
        let response: *mut AnyObject = msg_send![responses, alloc];
        let response: Option<Retained<AnyObject>> = Retained::from_retained(msg_send![
            response,
            initWithURL: url,
            statusCode: status,
            HTTPVersion: NSString::from_str("HTTP/1.1").as_objc_ptr(),
            headerFields: fields.as_ptr()
        ]);
        let Some(response) = response else {
            return;
        };
        let bytes: *mut AnyObject = msg_send![data, dataWithBytes: body.as_ptr().cast::<c_void>(), length: body.len() as NSUInteger];
        let (): () = msg_send![task, didReceiveResponse: response.as_ptr()];
        let (): () = msg_send![task, didReceiveData: bytes];
        let (): () = msg_send![task, didFinish];
    }
}

/// Every ask is answered at once: there is nothing to stop.
unsafe extern "C-unwind" fn stop(_: *mut AnyObject, _: Sel, _: *mut AnyObject, _: *mut AnyObject) {}

unsafe extern "C-unwind" fn goes(
    this: *mut AnyObject,
    _: Sel,
    _: *mut AnyObject,
    action: *mut AnyObject,
    says: *mut Says,
) {
    // SAFETY: WebKit calls on the main thread with a live action and block; no target frame is a window of its own.
    unsafe {
        let frame: *mut AnyObject = msg_send![action, targetFrame];
        let main = !frame.is_null() && msg_send![frame, isMainFrame];
        let to = address(msg_send![action, request]);
        let may =
            !frame.is_null() && shown(this as usize, |s| s.framed.allows(&to, main)) == Some(true);
        (*says).call((if may { ALLOW } else { 0 },));
    }
}

/// Another window: never one here, and for a link the person clicked, which the outer page passes on, the browser.
unsafe extern "C-unwind" fn another(
    _: *mut AnyObject,
    _: Sel,
    _: *mut AnyObject,
    _: *mut AnyObject,
    action: *mut AnyObject,
    _: *mut AnyObject,
) -> *mut AnyObject {
    // SAFETY: WebKit calls on the main thread with a live action.
    unsafe {
        let from: *mut AnyObject = msg_send![action, sourceFrame];
        let to = address(msg_send![action, request]);
        let web = to.starts_with("https://") || to.starts_with("http://");
        if web && !from.is_null() && msg_send![from, isMainFrame] {
            let url = NSURL::with_string(&NSString::from_str(&to));
            if let (Some(url), Some(spaces)) = (url, lookup_class(c"NSWorkspace")) {
                let space: *mut AnyObject = msg_send![spaces, sharedWorkspace];
                let _: bool = msg_send![space, openURL: url.as_ptr()];
            }
        }
    }
    null_mut()
}

/// Neither the camera nor the microphone.
unsafe extern "C-unwind" fn records(
    _: *mut AnyObject,
    _: Sel,
    _: *mut AnyObject,
    _: *mut AnyObject,
    _: *mut AnyObject,
    _: NSInteger,
    says: *mut Says,
) {
    // SAFETY: a live block of WebKit's.
    unsafe { (*says).call((DENY,)) }
}
