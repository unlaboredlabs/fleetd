//! Items from the person's own 1Password into the vault: search, tick, import. They are read and encrypted on the
//! machine that holds the person's token; no value comes through this app.

use link::calls::vault::{Ask, Came, Candidate};
use link::model::Trouble;
use rune::{Cx, El, TextEdit, Tx, col, row, text};

use super::fields::search;
use super::model::Sort;
use super::{Body, Sheet, Sheeted, dialog as sheeted, items, shell};
use crate::State as App;
use crate::kit::{self, Kind, Toast};
use crate::screens::settings::parts::{Tone, note, notice, said};
use crate::screens::settings::{Page, show_at};
use crate::theme;

pub struct Import {
    query: TextEdit,
    /// The search that is out.
    asked: u32,
    got: Option<Result<Vec<Candidate>, String>>,
    /// The places of those to import.
    picked: Vec<String>,
    /// What didn't come in, each with why.
    missed: Vec<(String, String)>,
}

pub fn open(s: &mut App) {
    s.screens.vault.sheet(Body::Import(Import {
        query: TextEdit::new(""),
        asked: 0,
        got: None,
        picked: Vec::new(),
        missed: Vec::new(),
    }));
}

fn import_of(s: &mut App) -> Option<(&mut u32, &mut Option<String>, &mut Import)> {
    match &mut s.screens.vault.sheet {
        Some(Sheet { n, trouble, body: Body::Import(import) }) => Some((n, trouble, import)),
        _ => None,
    }
}

fn at(s: &mut App) -> &mut TextEdit {
    let mine = &mut s.screens.vault;
    match &mut mine.sheet {
        Some(Sheet { body: Body::Import(import), .. }) => &mut import.query,
        _ => &mut mine.spare,
    }
}

fn find(s: &mut App, _: &mut Tx) {
    s.screens.vault.n += 1;
    let next = s.screens.vault.n;
    let Some((0, trouble, import)) = import_of(s).map(|(n, t, i)| (*n, t, i)) else {
        return;
    };
    let query = import.query.text.trim().to_string();
    if query.is_empty() || import.asked != 0 {
        return;
    }
    (import.asked, import.got, *trouble) = (next, None, None);
    (import.picked, import.missed) = (Vec::new(), Vec::new());
    s.send(Ask::Find { n: next, query }.into());
}

pub fn found(s: &mut App, n: u32, got: Result<Vec<Candidate>, Trouble>) {
    let Some((_, _, import)) = import_of(s).filter(|(_, _, i)| i.asked == n) else {
        return;
    };
    import.asked = 0;
    if let Ok(all) = &got {
        let new = all.iter().filter(|c| c.imported.is_none());
        import.picked = new.map(|c| c.at.clone()).collect();
    }
    import.got = Some(got.map_err(|why| said(&why)));
}

fn go(s: &mut App, _: &mut Tx) {
    s.screens.vault.n += 1;
    let next = s.screens.vault.n;
    let Some((n, trouble, import)) = import_of(s) else { return };
    if *n != 0 || import.picked.is_empty() {
        return;
    }
    (*n, *trouble) = (next, None);
    import.missed.clear();
    let refs = import.picked.clone();
    s.send(Ask::Import { n: next, refs }.into());
}

pub fn imported(s: &mut App, n: u32, got: Result<Came, Trouble>) {
    let Some((out, trouble, import)) = import_of(s).filter(|(out, ..)| **out == n) else {
        return;
    };
    *out = 0;
    let came = match got {
        Ok(came) => came,
        Err(why) => return *trouble = Some(said(&why)),
    };
    let title = |at: &str| {
        let all = import.got.as_ref().and_then(|got| got.as_ref().ok());
        let one = all.and_then(|all| all.iter().find(|c| c.at == at));
        one.map_or("An item".to_string(), |c| c.title.clone())
    };
    let missed: Vec<_> = came.errors.iter().map(|(at, why)| (title(at), why.clone())).collect();
    // What didn't come in stays ticked, to try again; the rest is in the vault now.
    let failed = |at: &str| came.errors.iter().any(|(e, _)| e == at);
    if let Some(Ok(all)) = &mut import.got {
        for one in all.iter_mut().filter(|c| import.picked.contains(&c.at) && !failed(&c.at)) {
            one.imported.get_or_insert_with(String::new);
        }
    }
    import.picked.retain(|at| failed(at));
    import.missed = missed;
    if came.errors.is_empty() {
        s.screens.vault.close();
    }
    if came.items > 0 {
        let title = format!("Imported {}", items(came.items));
        s.toast = Some(Toast::new(title, "1Password isn't asked again for them.").good());
    }
}

pub fn dialog(s: &App, cx: &Cx<App>, sheet: &Sheet, import: &Import) -> El {
    let title = "Import from 1Password".to_string();
    let words = "Read and encrypted on your machine; no value passes through this app or any agent.";
    let token = &s.screens.vault.own.token;
    if token.trouble.is_none() && matches!(token.last, Some(None)) {
        let words = "Importing reads your 1Password with your service account token, which isn't saved yet. Add it \
                     under Settings › Account › 1Password, then come back.";
        let to = |s: &mut App, tx: &mut Tx| {
            super::close(s);
            show_at(s, Page::Account, "onepassword.token", tx);
        };
        let foot = vec![
            kit::button(cx, "vault.cancel", "Cancel", Kind::Secondary, super::close).build(),
            kit::button(cx, "vault.go", "Open Account", Kind::Primary, to).build(),
        ];
        return shell(cx, title, None, vec![note(cx, words)], foot, super::FORM);
    }
    let (busy, looking) = (sheet.n != 0, import.asked != 0);
    let typed = !import.query.text.trim().is_empty();
    let field = search(
        cx,
        "vault.import.search",
        "Search 1Password",
        "Search your 1Password",
        &import.query,
        at,
        find,
    );
    let button = kit::button(cx, "vault.import.find", "Search", Kind::Secondary, find);
    let button = button.disabled(!typed || looking || busy).build();
    let mut body = vec![row().w_full().items_center().gap(8.0).child(field).child(button)];
    match &import.got {
        _ if looking => {
            let words = "Searching your 1Password. The first time on a machine, this can take a few minutes.";
            body.push(note(cx, words).role("status"));
        }
        Some(Err(why)) => body.push(notice(cx, Tone::Danger, format!("1Password: {why}"), None)),
        Some(Ok(all)) if all.is_empty() => {
            body.push(note(cx, "Nothing in your 1Password matches."));
        }
        Some(Ok(all)) => body.push(found_list(cx, import, all, busy)),
        None => {}
    }
    if !import.missed.is_empty() {
        let t = theme::of(cx);
        let one = |(title, why): &(String, String)| {
            text(format!("{title}: {why}")).font(theme::sm()).color(t.danger).wrap()
        };
        body.push(col().role("alert").w_full().gap(4.0).children(import.missed.iter().map(one)));
    }
    let count = import.picked.len();
    let verb = if count == 0 { "Import".into() } else { format!("Import {count}") };
    let it = Sheeted {
        title,
        words: Some(words.into()),
        body,
        verb: (&verb, "Importing…"),
        kind: Kind::Primary,
        ready: count > 0,
        width: super::WIDE,
    };
    sheeted(cx, sheet, it, go)
}

fn found_list(cx: &Cx<App>, import: &Import, all: &[Candidate], busy: bool) -> El {
    let one = |c: &Candidate| {
        let kind = match c.kind {
            link::calls::vault::Kind::Card => Sort::Card,
            link::calls::vault::Kind::Address => Sort::Address,
            _ => Sort::Login,
        };
        let there = c.imported.as_ref().map(|_| "already in the vault".to_string());
        let site = c.sites.first().cloned();
        let more = [Some(kind.one().to_string()), site, Some(c.vault.clone()), there];
        let more = more.into_iter().flatten().filter(|m| !m.is_empty()).collect::<Vec<_>>();
        let at = c.at.clone();
        let turn = move |s: &mut App| {
            let Some((0, _, import)) = import_of(s).map(|(n, t, i)| (*n, t, i)) else {
                return;
            };
            let was = import.picked.len();
            import.picked.retain(|p| *p != at);
            if import.picked.len() == was {
                import.picked.push(at.clone());
            }
        };
        let on = import.picked.contains(&c.at);
        let key = format!("vault.found.{}", c.at);
        kit::check(cx, key, c.title.clone(), Some(more.join(" · ")), on, busy, turn)
    };
    let out = col().w_full().gap(8.0).role("group").label("1Password items");
    out.children(all.iter().map(one))
}

