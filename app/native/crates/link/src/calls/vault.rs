//! Logins, cards, addresses and variables, and what used them. No value of one is kept or logged here.

use super::Desk;
use crate::conn::CallError;
use crate::json::Json;
use crate::wire::Shape;

#[derive(Debug)]
pub enum Ask {}

#[derive(Clone, Debug, PartialEq)]
pub enum Heard {}

pub enum Tag {}

#[derive(Default)]
pub struct Area {}

impl super::Area for Area {
    type Ask = Ask;
    type Heard = Heard;
    type Tag = Tag;

    fn ask(&mut self, _: &mut dyn Desk<Self>, ask: Ask) {
        match ask {}
    }

    fn answer(&mut self, _: &mut dyn Desk<Self>, tag: Tag, _: Result<Json<'_>, CallError>) {
        match tag {}
    }
}

/// The hub's calls made here; tests/schema.rs knows them.
pub const CALLS: &[&str] = &[];

/// Every `wire!` type here that the hub sends.
pub fn shapes() -> Vec<Shape> {
    Vec::new()
}
