//! One answer of the workspace made ready to draw, once as it arrives: a pointer over a chart, a fold, a press only
//! draws it again.

use std::collections::BTreeMap;
use std::rc::Rc;
use std::sync::Arc;

use link::calls::factory::{Figures, Merge, Want};

use super::ci::Ci;
use super::model::{self, Column, Sort};
use super::trend::{self, Times};
use crate::words;

pub struct Page {
    pub want: Want,
    pub data: Arc<Figures>,
    pub weekly: bool,
    pub columns: Vec<Column>,
    /// The period before in columns as wide, only when the workspace knows all of it.
    pub before: Option<Vec<Column>>,
    pub trend: Option<Vec<Times>>,
    pub prior: Option<Vec<Times>>,
    /// The columns that hold less than their days.
    pub cut: Vec<bool>,
    /// Each merge's day, in the person's zone.
    days: Vec<i64>,
    pub orders: BTreeMap<String, String>,
    /// CI by wall time, and by runner time; none when no change here had any.
    ci: [Option<Rc<Ci>>; 2],
}

/// The orders' titles an answer brings.
fn titles(data: &Figures) -> BTreeMap<String, String> {
    let named = data
        .requests
        .iter()
        .flat_map(|r| r.open_orders.iter().chain(&r.done_orders));
    let named = named.filter_map(|r| Some((r.order.clone(), r.title.clone()?)));
    let merged = data.merges.iter();
    named
        .chain(merged.filter_map(|m| Some((m.order.clone()?, m.order_title.clone()?))))
        .collect()
}

impl Page {
    pub fn of(want: Want, data: Arc<Figures>) -> Page {
        let weekly = model::weekly(data.days.len());
        let columns = model::columns(&data.days, weekly);
        // An older hub sends the days before even when it doesn't know all of them.
        let known = data.tiles.merged.was_per_day.is_some();
        let compare = data.compare.as_ref().filter(|_| known);
        let before = compare.map(|c| model::columns(&c.days, weekly));
        let was = data
            .tiles
            .to_merged
            .was_trend
            .as_ref()
            .filter(|_| compare.is_some());
        let prior = was.and_then(|t| t.iter().map(Times::of).collect());
        let cut = columns
            .iter()
            .map(|c| {
                trend::bounds(c.from, c.to, data.since.0, data.until.0).2 || (weekly && c.days < 7)
            })
            .collect();
        let days = data
            .merges
            .iter()
            .map(|m| words::day(m.merged_at.0))
            .collect();
        let orders = titles(&data);
        let trend = trend::trend(&data, &columns);
        Page {
            want,
            weekly,
            columns,
            before,
            trend,
            prior,
            cut,
            days,
            orders,
            ci: [false, true].map(|runner| Ci::of(&data, runner).map(Rc::new)),
            data,
        }
    }

    /// The merges of a column that came with the answer.
    pub fn merged(&self, i: usize) -> impl Iterator<Item = &Merge> {
        let c = &self.columns[i];
        let all = self.data.merges.iter().zip(&self.days);
        all.filter(|(_, d)| c.holds(**d)).map(|(m, _)| m)
    }

    pub fn ci(&self, runner: bool) -> Option<&Rc<Ci>> {
        self.ci[usize::from(runner)].as_ref()
    }

    pub fn order(&self, id: &str) -> Option<String> {
        self.orders.get(id).cloned()
    }

    /// The merges of a column that came with the answer; every one of it when none is picked.
    fn here(&self, picked: Option<usize>) -> usize {
        match picked.and_then(|i| self.columns.get(i)) {
            Some(c) => self.days.iter().filter(|d| c.holds(**d)).count(),
            None => self.data.merges.len(),
        }
    }

    pub fn total(&self, picked: Option<usize>) -> u32 {
        picked
            .and_then(|i| self.columns.get(i))
            .map_or(self.data.tiles.merged.n, Column::total)
    }

    /// What has to be read by itself to list a column whose merges the answer leaves out.
    pub fn detail(&self, picked: Option<usize>) -> Option<Want> {
        let c = &self.columns[picked?];
        if self.here(picked) >= c.total() as usize || self.data.days.len() <= c.days {
            return None;
        }
        let (since, until, _) = trend::bounds(c.from, c.to, self.data.since.0, self.data.until.0);
        Some(Want {
            since,
            until: Some(until),
            compare: false,
            bot: self.want.bot.clone(),
        })
    }
}

/// The merges on show: of the answer, or of a picked column's own.
pub struct Rows {
    pub from: Arc<Figures>,
    /// In the table's order.
    pub all: Vec<usize>,
    /// The timed ones, slowest first.
    pub slow: Vec<usize>,
    /// The orders' titles, those a column's own answer brings with them.
    pub orders: BTreeMap<String, String>,
}

impl Rows {
    /// `from` is the page's own answer or the picked column's.
    pub fn of(page: &Page, from: Arc<Figures>, picked: Option<usize>, by: Sort) -> Rows {
        let own = Arc::ptr_eq(&from, &page.data);
        let column = picked.filter(|_| own).and_then(|i| page.columns.get(i));
        let keep = |i: usize| column.is_none_or(|c| page.days.get(i).is_some_and(|d| c.holds(*d)));
        let mut orders = page.orders.clone();
        if !own {
            orders.extend(titles(&from));
        }
        let title = |id: &str| orders.get(id).cloned();
        let all = model::sorted(&from.merges, keep, by, &title);
        let slowest = Sort {
            key: model::Key::ToMerged,
            down: true,
        };
        let timed = |i: usize| keep(i) && from.merges[i].to_merged.is_some();
        let slow = model::sorted(&from.merges, timed, slowest, &title);
        Rows {
            from,
            all,
            slow,
            orders,
        }
    }
}

#[cfg(test)]
mod tests {
    use link::json::Json;
    use link::wire::Wire;

    use super::*;

    #[test]
    fn a_merge_brings_its_orders_title() {
        // An order in neither list of the requests, as one that was stopped or that nobody asked for.
        let text = r#"{"since":"2026-10-13T00:00:00Z","until":"2026-10-19T12:00:00Z","days":[],"mergesTotal":2,"merges":[
            {"mergedAt":"2026-10-19T11:00:00Z","repo":"github.com/acme/web","prNumber":1,"route":"train","touches":0,
             "workstreamId":"o1","workstreamTitle":"Zip the exports"},
            {"mergedAt":"2026-10-19T10:00:00Z","repo":"github.com/acme/web","prNumber":2,"route":"train","touches":0,
             "workstreamId":"o2","workstreamTitle":"Fix the currency cache"}],
            "coverage":{"repos":[],"stale":[],"invisible":[]},"tiles":{
            "merged":{"n":2,"perDay":1,"byRoute":{"train":2,"fleetdByHand":0,"outside":0,"direct":0},"spark":[]},
            "orderToMerged":{"n":0,"fromOpened":0,"noOrder":0,"spark":[]},
            "human":{"totalMs":0,"lowMs":0,"prs":0,"outsideTotalMs":0,"outsidePrs":0,"spark":[]},
            "throughFleetd":{"n":0,"lines":[],"spark":[]}}}"#;
        let data = Figures::wire(Json::parse(text.as_bytes()).expect("json")).expect("figures");
        let want = Want {
            since: 0,
            until: None,
            compare: false,
            bot: None,
        };
        let page = Page::of(want, Arc::new(data));
        let by = Sort {
            key: model::Key::Order,
            down: false,
        };
        let rows = Rows::of(&page, page.data.clone(), None, by);
        assert_eq!(rows.all, [1, 0], "sorted by the titles");
        let title = |id: &str| rows.orders.get(id).cloned();
        let csv = model::csv(rows.all.iter().map(|i| &rows.from.merges[*i]), &title);
        assert!(csv.contains(",Fix the currency cache,") && csv.contains(",Zip the exports,"), "{csv}");
    }
}
