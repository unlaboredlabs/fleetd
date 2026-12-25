//! Time over a week of made-up work: today's app reads the same file, which `FLEETD_FIXTURE` names. Its answers have
//! no dates of their own, so what is asked for is found by whose time it is.

use std::sync::Arc;
use std::sync::mpsc::channel;

use link::calls;
use link::calls::time::{
    Ask, At, Coverage, Figures, Findings, Heard, List, Order, Scope, Step, Steps, Total, Want,
    Whole, Window,
};
use link::json::Json;
use link::model::{BotId, Command, Event};
use link::wire::Wire;
use rune::{Env, Runtime};
use ui::State;
use ui::screens::Screen;
use ui::screens::time as page;

use crate::fixture;

/// Puts the pointer this far along something, in a window of 1240 by 1000.
fn point(s: &mut State, key: &str, share: f32) {
    let env = Env::new(false, 1.0);
    let mut rt = Runtime::new(std::mem::take(s), ui::view, (1240.0, 1000.0), env);
    (0..4).for_each(|i| {
        rt.frame(f64::from(i) * 0.1);
    });
    let [x, y, w, h] = rt.presented(key).expect("it is there").0;
    rt.pointer_move(x + w * share, y + h / 2.0);
    rt.frame(0.5);
    *s = std::mem::take(&mut rt.state);
}

/// A scene's name begins with its part's: "time-…".
pub const ALL: &[crate::Scene] = &[
    ("time-all", |s| start(s, "{}", |_| {})),
    ("time-compare", |s| start(s, r#"{"compare":true}"#, |_| {})),
    ("time-order", |s| start(s, "{}", order)),
    ("time-order-breakdown", |s| {
        start(s, "{}", |s| {
            order(s);
            page::breakdown(s);
        })
    }),
    ("time-order-lit", |s| {
        start(s, "{}", order);
        page::light_part(s, 1);
    }),
    ("time-order-card", |s| {
        start(s, "{}", order);
        point(s, "time.track/1", 0.115);
    }),
    ("time-insights", |s| {
        start(s, r#"{"compare":true}"#, page::insights)
    }),
    ("time-list", |s| {
        start(s, "{}", |s| {
            order(s);
            page::list(s, 12);
        })
    }),
    ("time-list-days", |s| start(s, "{}", |s| page::list(s, 12))),
    ("time-around", |s| {
        start(s, "{}", |s| {
            order(s);
            let at = At {
                machine: "devbox".into(),
                thread: "lead-storefront".into(),
                item: "toolu_1100013".into(),
            };
            page::read_around(s, at);
        })
    }),
    ("time-loading", |s| {
        s.shell.now = Some(0);
        s.turn(Screen::Time);
    }),
];

fn order(s: &mut State) {
    page::of_order(s, Some("W8".into()));
}

fn start(s: &mut State, filters: &str, then: fn(&mut State)) {
    let name = std::env::var("FLEETD_FIXTURE").expect("a file of today's app's fixtures");
    *s = fixture::load(&name, "storefront");
    let (link, asked) = channel();
    s.link = Some(link);
    s.shell.keep("time.filters", filters);
    s.turn(Screen::Time);
    then(s);
    let bytes = fixture::read(&name);
    let hub = Hub::new(&bytes, s.shell.now.unwrap_or(0));
    let asks: Vec<Command> = asked.try_iter().collect();
    for ask in asks {
        let Command::Ask(calls::Ask::Time(ask)) = ask else {
            continue;
        };
        for heard in hub.answer(ask) {
            s.apply(Event::Heard(calls::Heard::Time(heard)));
        }
    }
}

/// The calls of a file, each with its input and answer, and the moment it was made.
pub struct Hub<'a>(Vec<(String, Json<'a>, Json<'a>)>, i64);

impl<'a> Hub<'a> {
    pub fn new(bytes: &'a [u8], now: i64) -> Hub<'a> {
        let calls = Json::parse(bytes).and_then(|j| j.get("calls")?.items());
        let one = |c: Json<'a>| {
            let output = c.get("outcome")?.get("output")?;
            Some((c.get("tool")?.str()?.into(), c.get("input")?, output))
        };
        Hub(calls.expect("calls").filter_map(one).collect(), now)
    }

    /// What the first call of `tool` with an input like this answers.
    fn find(&self, tool: &str, like: impl Fn(Json<'a>) -> bool) -> Option<Json<'a>> {
        let found = |c: &&(String, Json<'a>, Json<'a>)| c.0 == tool && like(c.1);
        self.0.iter().find(found).map(|c| c.2)
    }

    fn of(
        &self,
        tool: &str,
        want: &Want,
        before: bool,
        more: impl Fn(Json<'a>) -> bool,
    ) -> Option<Json<'a>> {
        self.find(tool, |i| {
            let scope = i.get("scope");
            let word = |k: &str| scope?.get(k)?.str().map(String::from);
            let same = match &want.scope {
                Scope::Order(id) => word("workstreamId").as_ref() == Some(id),
                Scope::Machine(id) => word("machineId").as_ref() == Some(id),
                Scope::Bot(bot) => {
                    let of = scope
                        .and_then(|s| s.get("projectRef"))
                        .and_then(BotId::wire);
                    of.as_ref() == Some(bot)
                }
                Scope::All => word("kind").as_deref() == Some("fleet"),
            };
            same && i.get("compare").is_some() == before && more(i)
        })
    }

    /// Every step of a piece of work, page by page.
    fn steps(&self, want: &Want, order: &str) -> Option<Heard> {
        let mut steps: Vec<Step> = Vec::new();
        let (mut coverage, mut after) = (None, None);
        loop {
            let page = self.of("time_spans", want, false, |i| {
                let from = i.get("afterId").and_then(Json::u64);
                i.get("kinds").is_none() && i.get("rule").is_none() && from == after
            });
            let Some(page) = page else { break };
            coverage = page.get("coverage").and_then(Coverage::wire).or(coverage);
            steps.extend(page.get("spans").and_then(list::<Step>).unwrap_or_default());
            after = page.get("nextAfterId").and_then(Json::u64);
            if after.is_none() {
                break;
            }
        }
        let came = Steps {
            steps,
            whole: true,
            coverage: coverage?,
            read: self.1,
        };
        Some(Heard::Steps(order.into(), Ok(came)))
    }

    pub fn answer(&self, ask: Ask) -> Vec<Heard> {
        let mut out = Vec::new();
        match ask {
            Ask::Show(None) => {}
            Ask::Show(Some(show)) => {
                let want = &show.want;
                let compared = show.before.is_some();
                let Some(json) = self.of("time_breakdown", want, compared, |_| true) else {
                    return out;
                };
                let figures = Figures::wire(json).expect("figures");
                if let (Some(span), Some(was)) = (show.before, json.get("compare")) {
                    let kinds = was.get("byCategory").and_then(Json::items);
                    let was = Figures {
                        agents: was.get("agentMs").and_then(Json::f64).unwrap_or(0.0) as i64,
                        kinds: kinds
                            .into_iter()
                            .flatten()
                            .filter_map(Total::wire)
                            .collect(),
                        ..figures.clone()
                    };
                    out.push(Heard::Figures(want.over(span), Ok(Arc::new(was))));
                }
                out.push(Heard::Figures(want.clone(), Ok(Arc::new(figures))));
                let found = self.of("time_insights", want, compared, |_| true);
                let found = Findings {
                    findings: found
                        .and_then(|j| list(j.get("insights")?))
                        .unwrap_or_default(),
                    role: want.role.clone(),
                };
                out.push(Heard::Findings(
                    want.clone(),
                    show.before,
                    Ok(Arc::new(found)),
                ));
                if let Scope::Order(id) = &want.scope {
                    out.extend(self.steps(want, id));
                    let whole = self.find("order_get", |i| {
                        i.get("workstreamId").and_then(Json::str).as_deref() == Some(id)
                    });
                    let whole = whole.and_then(Whole::wire);
                    out.extend(whole.map(|w| Heard::Order(Arc::new(w))));
                }
            }
            Ask::List(want, pick) => {
                let same = |i: Json| {
                    let kinds = i.get("kinds").and_then(Json::items);
                    let kinds: Vec<_> = kinds.into_iter().flatten().filter_map(Json::str).collect();
                    let rule = i.get("rule").and_then(Json::str);
                    kinds == pick.kinds && rule.as_deref() == pick.rule.as_deref()
                };
                let steps = self.of("time_spans", &want, false, same);
                let sent = List {
                    steps: steps
                        .and_then(|j| list(j.get("spans")?))
                        .unwrap_or_default(),
                    ..List::default()
                };
                out.push(Heard::List(want, pick, Ok(Arc::new(sent))));
            }
            Ask::Around(at) => {
                let word = |i: Json, k: &str| i.get(k).and_then(Json::str).map(String::from);
                let window = self.find("thread_window", |i| {
                    word(i, "threadId").as_ref() == Some(&at.thread)
                        && word(i, "itemId").as_ref() == Some(&at.item)
                });
                let window = window.and_then(Window::wire).expect("a transcript");
                out.push(Heard::Around(at, Ok(Arc::new(window))));
            }
            Ask::Names(_) => {
                let all = self.find("orders_board", |i| i.get("projectRef").is_none());
                let orders: Vec<Order> =
                    all.and_then(|j| list(j.get("orders")?)).unwrap_or_default();
                out.push(Heard::Names(Arc::new(orders)));
            }
        }
        out
    }
}

fn list<T: Wire>(j: Json) -> Option<Vec<T>> {
    j.items().map(|i| i.filter_map(T::wire).collect())
}
