//! Approvals, asks, sealed secrets and sign-ins: what a message carries, what the person does with it, what comes back.

pub mod call;
pub mod google;
pub mod hidden;
pub mod proposal;
pub mod value;
mod zone;

/// A message's `item`.
#[derive(Clone, Debug, PartialEq)]
pub enum Item {}

/// What the person did with a card.
#[derive(Debug)]
pub enum Act {}

/// What the hub said to it.
#[derive(Clone, Debug, PartialEq)]
pub enum Heard {}
