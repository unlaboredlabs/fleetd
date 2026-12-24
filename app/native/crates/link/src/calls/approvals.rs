//! Approvals, asks, sealed secrets and sign-ins: what a message carries, what the person does with it, what comes back.

/// A message's `item`.
#[derive(Clone, Debug, PartialEq)]
pub enum Item {}

impl crate::wire::Wire for Item {
    fn wire(_: crate::json::Json<'_>) -> Option<Self> {
        None
    }
    fn shape() -> crate::wire::Shape {
        crate::wire::Shape::Any
    }
}

/// What the person did with a card.
#[derive(Debug)]
pub enum Act {}

/// What the hub said to it.
#[derive(Clone, Debug, PartialEq)]
pub enum Heard {}
