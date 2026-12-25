//! Which rows the palette shows for what is typed, and in which order: today's ranking (`screens/palette/rank.ts`,
//! `frecency.ts`). A forgiving match, letters in order anywhere ("dn" finds "desktop-notify"), and what is run often and
//! lately rises.

use std::collections::BTreeMap;
use std::rc::Rc;

use super::Group;
use super::items::{Action, Item};

/// How often each row was run, and when last (ms since 1970).
pub type Uses = BTreeMap<String, (u64, i64)>;

const DAY: i64 = 86_400_000;
/// What is remembered, at most; the least used goes first.
const KEEP: usize = 50;
/// The most used rows shown first when nothing is typed.
const SUGGESTED: usize = 5;
const LIMIT: usize = 60;

/// Runs count less as they age.
fn weight(&(count, last): &(u64, i64), now: i64) -> f64 {
    let age = now - last;
    let share = match age {
        _ if age < DAY => 1.0,
        _ if age < 7 * DAY => 0.6,
        _ if age < 30 * DAY => 0.3,
        _ => 0.1,
    };
    count as f64 * share
}

pub fn used(uses: &mut Uses, id: &str, now: i64) {
    let count = uses.remove(id).map_or(0, |(count, _)| count);
    while uses.len() >= KEEP {
        let least = uses
            .iter()
            .min_by(|a, b| weight(a.1, now).total_cmp(&weight(b.1, now)))
            .map(|(id, _)| id.clone());
        uses.remove(&least.unwrap_or_default());
    }
    uses.insert(id.into(), (count + 1, now));
}

fn letters(query: &str) -> Vec<char> {
    let small = query.chars().flat_map(char::to_lowercase);
    small.filter(|c| !c.is_whitespace()).collect()
}

/// A score this low for so many letters is a match too scattered to mean anything.
fn floor(letters: &[char]) -> i32 {
    2 * letters.len() as i32
}

/// The best way the letters lie in `text`, in order: its score and the places of the letters, counted in characters.
fn find(letters: &[char], text: &str) -> Option<(i32, Vec<usize>)> {
    // One for each character, so that a place in one is a place in the other.
    let small = text.chars().map(|c| c.to_lowercase().next().unwrap_or(c));
    // Most of a thousand rows don't have the letters: that is seen without copying any.
    let first = *letters.first()?;
    let mut rest = small.clone();
    if !letters.iter().all(|&letter| rest.any(|c| c == letter)) {
        return None;
    }
    let hay: Vec<char> = small.collect();
    let mut hits = Vec::<usize>::with_capacity(letters.len());
    let mut from = |start: usize| {
        let (mut score, mut at) = (0, start);
        hits.clear();
        for &letter in letters {
            let found = at + hay[at..].iter().position(|&c| c == letter)?;
            score += 1;
            if found == 0 || !hay[found - 1].is_alphanumeric() {
                score += 8;
            }
            match hits.last() {
                Some(&last) if last + 1 == found => score += 6,
                Some(&last) => score -= (found - last - 1).min(6) as i32,
                None if found == 0 => score += 10,
                None => {}
            }
            hits.push(found);
            at = found + 1;
        }
        Some((score, start))
    };
    let starts = (0..hay.len()).filter(|&i| hay[i] == first);
    // The first of the best, as every later one must beat it.
    let best = starts.map_while(&mut from).reduce(|best, one| match one {
        (score, _) if score > best.0 => one,
        _ => best,
    });
    let (score, _) = from(best?.1)?;
    Some((score, hits))
}

/// The bytes of `text` that the query found, to be coloured.
pub fn lit(query: &str, text: &str) -> Vec<(u32, u32)> {
    let letters = letters(query);
    let Some((_, hits)) = find(&letters, text).filter(|(score, _)| *score >= floor(&letters))
    else {
        return Vec::new();
    };
    let mut out: Vec<(u32, u32)> = Vec::new();
    for (i, (at, c)) in text.char_indices().enumerate() {
        if hits.binary_search(&i).is_err() {
            continue;
        }
        let (from, to) = (at as u32, (at + c.len_utf8()) as u32);
        match out.last_mut() {
            Some(last) if last.1 == from => last.1 = to,
            _ => out.push((from, to)),
        }
    }
    out
}

fn score(query: &str, letters: &[char], item: &Item) -> Option<i32> {
    let of = |text: &str| find(letters, text).map(|(score, _)| score);
    // A detail is a sentence, where scattered letters find nearly anything: every typed word must begin one of its own.
    let detail = || {
        // Every bot's says the same.
        if item.group == Group::Bots {
            return None;
        }
        let words = item.detail.split(|c: char| !c.is_alphanumeric());
        let begins = |word: &str, typed: &str| {
            let mut word = word.chars().flat_map(char::to_lowercase);
            let mut typed = typed.chars().flat_map(char::to_lowercase);
            typed.all(|c| word.next() == Some(c))
        };
        query
            .split_whitespace()
            .all(|typed| words.clone().any(|word| begins(word, typed)))
            .then(|| of(&item.detail).unwrap_or(0) / 2)
    };
    let named = item.also.iter().filter_map(|word| of(word));
    named.chain(of(&item.title)).chain(detail()).max()
}

/// The rows for what is typed, each group once, as places in `items`; with nothing typed the most used come first, and
/// how many those are.
pub fn rank(query: &str, items: &[Rc<Item>], uses: &Uses, now: i64) -> (usize, Vec<usize>) {
    let use_of = |i: usize| uses.get(&items[i].id).map_or(0.0, |u| weight(u, now));
    let letters = letters(query);
    if letters.is_empty() {
        let mut most: Vec<usize> = (0..items.len()).filter(|&i| use_of(i) > 0.0).collect();
        most.sort_by(|&a, &b| use_of(b).total_cmp(&use_of(a)));
        most.truncate(SUGGESTED);
        let mut rest: Vec<usize> = (0..items.len())
            .filter(|i| !items[*i].typed_only && !most.contains(i))
            .collect();
        rest.sort_by_key(|&i| items[i].group);
        let suggested = most.len();
        most.extend(rest);
        most.truncate(LIMIT);
        return (suggested, most);
    }
    let mut found: Vec<(i32, usize)> = (0..items.len())
        .filter_map(|i| {
            let score = score(query, &letters, &items[i]).filter(|s| *s >= floor(&letters))?;
            // Use decides close calls only.
            let boost = (4.0 * (1.0 + use_of(i)).log2()).round().min(8.0);
            Some((score + boost as i32, i))
        })
        .collect();
    found.sort_by_key(|&(score, i)| (-score, items[i].group));
    found.truncate(LIMIT);
    let mut groups: Vec<Group> = Vec::new();
    for &(_, i) in &found {
        if !groups.contains(&items[i].group) {
            groups.push(items[i].group);
        }
    }
    let of = |i: usize| groups.iter().position(|g| *g == items[i].group);
    found.sort_by_key(|&(_, i)| of(i));
    (0, found.into_iter().map(|(_, i)| i).collect())
}

/// A row's further actions for what is typed, as places in `actions`; in their own order with nothing typed.
pub fn actions(query: &str, actions: &[Action]) -> Vec<usize> {
    let letters = letters(query);
    let found = |(i, action): (usize, &Action)| {
        let score = if letters.is_empty() {
            0
        } else {
            find(&letters, action.title)?.0
        };
        (score >= floor(&letters)).then_some((score, i))
    };
    let mut found: Vec<(i32, usize)> = actions.iter().enumerate().filter_map(found).collect();
    found.sort_by_key(|&(score, _)| -score);
    found.into_iter().map(|(_, i)| i).collect()
}

#[cfg(test)]
mod tests {
    use super::super::items::At;
    use super::*;

    fn titles(query: &str, items: &[Rc<Item>], uses: &Uses) -> Vec<String> {
        let (_, rows) = rank(query, items, uses, 0);
        rows.iter().map(|&i| items[i].title.clone()).collect()
    }

    #[test]
    fn what_is_typed_finds_the_bot_that_is_meant() {
        let bot = |title: &str| {
            let id = link::model::BotId {
                machine: "devbox".into(),
                project: title.into(),
            };
            let at = At {
                workspace: "w".into(),
                bot: id,
            };
            Rc::new(Item::bot(at, title, None))
        };
        let all = [
            bot("desktop-notify"),
            bot("Prompts for fleetd"),
            bot("Штаб"),
        ];
        let none = Uses::new();
        assert_eq!(titles("dn", &all, &none), ["desktop-notify"]);
        assert_eq!(titles("ШТ", &all, &none), ["Штаб"]);
        assert!(titles("xq", &all, &none).is_empty());
        // The word, not the first "f"; in bytes, so that a letter of two is whole.
        assert_eq!(lit("fleetd", "Prompts for fleetd"), [(12, 18)]);
        assert_eq!(lit("та", "Штаб"), [(2, 6)]);
        // What was run often comes first when nothing is typed.
        let mut uses = Uses::new();
        used(&mut uses, "bot:w:devbox/Штаб", 0);
        assert_eq!(titles("", &all, &uses)[0], "Штаб");
    }
}
