//! The calls behind the cards. Each act on a request goes out once: while one is on its way, another on the same
//! request is dropped, whoever sent it.

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use super::item::Request;
use super::{Act, Heard, Now, State};
use crate::conn::CallError;
use crate::json::{Json, Obj};
use crate::seal::{self, Secret};
use crate::wire;
use crate::wire::{Raw, Shape, Wire};

pub(super) const TIMEOUT: Duration = Duration::from_secs(30);
/// Reading items from 1Password may install its SDK on a machine first.
const IMPORT: Duration = Duration::from_secs(240);
const BRING: &str = "vault_import";
/// What a call comes back to, on the link's own thread.
pub type Done = Box<dyn FnOnce(Result<Json<'_>, CallError>) + Send>;

/// The connection, as far as the cards need it.
pub trait Calls: Clone + Send + 'static {
    /// `input` is a JSON object. It never blocks.
    fn call(&self, tool: &str, input: String, timeout: Duration, done: Done);
}

wire! {
    Listed = "RequestsListOutput" { requests "requests": Vec<Request> }
    Ended = "SignInDismissOutput" { request "request": Request }
    Brought = "VaultImportOutput" { errors "errors": Vec<Missed>, items "items": Vec<Raw> }
    Missed = "VaultImportError" { at "ref": String, message "message": String }
}

pub(super) fn shapes() -> [Shape; 3] {
    [Listed::shape(), Ended::shape(), Brought::shape()]
}

#[derive(Default)]
struct Shared {
    /// The requests with an act on its way.
    flying: BTreeSet<String>,
    /// How many reads of the requests have started.
    reads: u64,
    reading: bool,
    /// Something changed while a read was on its way.
    again: bool,
    /// Which workspace: an answer from an earlier one is nobody's.
    workspace: u64,
}

/// One per link. A clone is the same one.
#[derive(Clone)]
pub struct Approvals<C> {
    calls: C,
    emit: Arc<dyn Fn(Heard) + Send + Sync>,
    shared: Arc<Mutex<Shared>>,
}

/// An act on its way: when nothing ever answers it (the link ended), it is over all the same, and says so.
struct Flight<C: Calls> {
    of: Approvals<C>,
    request: String,
    workspace: u64,
    over: bool,
    /// What went wrong is said in the workspace's own words: an import's names what the person ticked.
    tells: bool,
}

impl<C: Calls> Flight<C> {
    fn land(&mut self, out: Result<Now, CallError>) {
        self.over = true;
        let after = {
            let mut shared = self.of.shared();
            if shared.workspace != self.workspace {
                return;
            }
            shared.flying.remove(&self.request);
            shared.reads
        };
        let request = std::mem::take(&mut self.request);
        self.of.tell(match out {
            Ok(now) => Heard::Took {
                request,
                after,
                now,
            },
            Err(e) => {
                let code = e.code.clone();
                let why = self.tells.then(|| {
                    let t = crate::calls::vault::trouble(e);
                    [Some(t.message), t.fix]
                        .into_iter()
                        .flatten()
                        .collect::<Vec<_>>()
                        .join(" ")
                });
                Heard::Failed { request, code, why }
            }
        });
    }
}

impl<C: Calls> Drop for Flight<C> {
    fn drop(&mut self) {
        if !self.over {
            self.land(Err(CallError::offline()));
        }
    }
}

impl<C: Calls> Approvals<C> {
    pub fn new(calls: C, emit: impl Fn(Heard) + Send + Sync + 'static) -> Self {
        Self {
            calls,
            emit: Arc::new(emit),
            shared: Arc::default(),
        }
    }

    fn shared(&self) -> MutexGuard<'_, Shared> {
        self.shared.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub(super) fn tell(&self, heard: Heard) {
        (self.emit)(heard);
    }

    pub(super) fn ask(
        &self,
        tool: &str,
        input: String,
        timeout: Duration,
        done: impl FnOnce(Result<Json<'_>, CallError>) + Send + 'static,
    ) {
        self.calls.call(tool, input, timeout, Box::new(done));
    }

    /// Another workspace, or none: call it before its first [`reread`](Self::reread).
    pub fn clear(&self) {
        let mut shared = self.shared();
        *shared = Shared {
            workspace: shared.workspace + 1,
            reads: shared.reads,
            ..Shared::default()
        };
        drop(shared);
        self.tell(Heard::Cleared);
    }

    /// Reads the requests anew: once connected, and on each `request.*` event. However many come while one read is on
    /// its way, one more follows it.
    pub fn reread(&self) {
        let mut shared = self.shared();
        if shared.reading {
            shared.again = true;
            return;
        }
        shared.reading = true;
        shared.reads += 1;
        let (read, workspace) = (shared.reads, shared.workspace);
        drop(shared);
        let me = self.clone();
        self.ask(
            "requests_list",
            Obj::new().num("limit", 100).end(),
            TIMEOUT,
            move |out| {
                let mut shared = me.shared();
                if shared.workspace != workspace {
                    return;
                }
                shared.reading = false;
                let again = std::mem::take(&mut shared.again);
                drop(shared);
                if let Some(listed) = out.ok().and_then(Listed::wire) {
                    me.tell(Heard::Requests {
                        read,
                        all: listed.requests,
                    });
                }
                if again {
                    me.reread();
                }
            },
        );
    }

    /// Does what the person did.
    pub fn act(&self, act: Act) {
        match act {
            Act::Answer {
                request,
                yes,
                confirmation,
            } => {
                let input = Obj::new()
                    .str("requestId", &request)
                    .str("decision", if yes { "approve" } else { "deny" })
                    .maybe(confirmation.filter(|_| yes), |o, id| {
                        o.str("confirmationId", &id)
                    });
                let state = if yes { State::Approved } else { State::Denied };
                self.fly(
                    request,
                    "approval_answer",
                    || Ok(input.end()),
                    |_| Now::is(state),
                );
            }
            Act::Give {
                request,
                seal_to,
                value,
            } => self.submit(request, &seal_to, &value, None),
            Act::SignIn {
                request,
                seal_to,
                login,
                save,
            } => self.submit(request, &seal_to, &login.0, Some(save)),
            Act::End { request } => {
                let input = Obj::new().str("requestId", &request).end();
                self.fly(
                    request,
                    "sign_in_dismiss",
                    || Ok(input),
                    |out| Now {
                        by: Ended::wire(out).and_then(|e| e.request.now.by),
                        ..Now::is(State::Withdrawn)
                    },
                );
            }
            Act::Import { request, items } => {
                let refs = items.iter().map(|(at, _)| &**at);
                let input = Obj::new().str("proposalId", &request);
                let input = input.strs("refs", refs).end();
                self.fly(
                    request,
                    BRING,
                    || Ok(input),
                    move |out| {
                        let brought = Brought::wire(out);
                        let missed = brought.iter().flat_map(|b| &b.errors).map(|e| {
                            let title = items.iter().find(|(at, _)| *at == e.at);
                            format!("{}: {}", title.map_or(&e.at, |(_, t)| t), e.message)
                        });
                        Now {
                            missed: Some(missed.collect::<Vec<_>>().join(" "))
                                .filter(|m| !m.is_empty()),
                            imported: brought.as_ref().map(|b| b.items.len() as u64),
                            ..Now::is(State::Stored)
                        }
                    },
                );
            }
            Act::Dismiss { request } => {
                let input = Obj::new().str("proposalId", &request);
                let input = input.bool("dismiss", true).end();
                self.fly(request, BRING, || Ok(input), |_| Now::is(State::Denied));
            }
            Act::Search { request, site } => self.clone().search(request, site),
            Act::Connect {
                request,
                site,
                token,
                machines,
            } => self.clone().connect(request, site, &token, &machines),
            Act::Pick {
                request,
                item,
                code,
                seal_to,
            } => self.clone().import(request, &item, code, seal_to),
        }
    }

    /// `value` is sealed here; only the box leaves this computer.
    fn submit(&self, request: String, seal_to: &str, value: &Secret, save: Option<bool>) {
        let id = request.clone();
        let input = || {
            let sealed = seal::seal(seal_to, value).map_err(|_| "invalid")?;
            Ok(Obj::new()
                .str("requestId", &id)
                .str("sealed", &sealed)
                .maybe(save, |o, s| o.bool("save", s))
                .end())
        };
        self.fly(request, "secret_submit", input, |_| Now::is(State::Stored));
    }

    fn fly(
        &self,
        request: String,
        tool: &str,
        input: impl FnOnce() -> Result<String, &'static str>,
        now: impl FnOnce(Json<'_>) -> Now + Send + 'static,
    ) {
        let mut shared = self.shared();
        if !shared.flying.insert(request.clone()) {
            return;
        }
        let mut flight = Flight {
            of: self.clone(),
            request,
            workspace: shared.workspace,
            over: false,
            tells: tool == BRING,
        };
        drop(shared);
        let time = if tool == BRING { IMPORT } else { TIMEOUT };
        match input() {
            Ok(input) => self.ask(tool, input, time, move |out| flight.land(out.map(now))),
            Err(code) => flight.land(Err(CallError {
                code: code.into(),
                ..CallError::offline()
            })),
        }
    }
}
