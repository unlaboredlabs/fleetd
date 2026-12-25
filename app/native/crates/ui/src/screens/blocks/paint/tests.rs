//! What each language's reader makes of a line of it, as today's app colours it, and that half a program stops none.

use super::*;

/// The coloured words, each before its tone's letter.
fn said(lang: &str, code: &str) -> String {
    let one = |(a, b, tone): (usize, usize, Tone)| {
        let letter = match tone {
            Comment => 'c',
            Keyword => 'k',
            Text => 's',
            Constant => 'n',
            Function => 'f',
            Parameter => 'p',
            Quiet => 'q',
            Link => 'l',
            Added => '+',
            Removed => '-',
            Strong => 'b',
            Slanted => 'i',
        };
        format!("{}·{letter}", &code[a..b])
    };
    read(lang, code).into_iter().map(one).collect::<Vec<_>>().join(" ")
}

const SAMPLES: &[(&str, &str, &str)] = &[
    ("ts", "const at: Day = f(\"é\", 12) // 完了", "const·k :·k Day·f =·k f·f \"é\"·s ,·q 12·n // 完了·c"),
    ("tsx", "return <Row wide={n}>Two words</Row>;", "return·k Row·n wide·f =·k Row·n"),
    ("js", "x.map((a) => `n ${a.b}!`).at(-1)", "x·n .map·f =>·k `n ·s ${·k a·n }·k !`·s at·f -·k 1·n"),
    ("rust", "fn a<'x>(s: &'x str) { b!(\"é\\\"\", 'c', 0xff) }", "fn·k x·f :·k &·k x·f str·f b!·f \"é\\\"\"·s 'c'·s 0xff·n"),
    ("go", "func (s *Store) Get(id int) error { return nil }", "func·k *·k Store·f Get·f int·k error·k return·k nil·n"),
    ("python", "def f(self, n=1):\n    return f\"{n}\" # one", "def·k f·f self·p ,·q n·p =·k 1·n :·q return·k f·k \"·s {·n }·n \"·s # one·c"),
    ("json", "{\"a\": [1, true, null, \"b\"]}", "\"a\"·k :·q 1·n ,·q true·n ,·q null·n ,·q \"b\"·s"),
    ("toml", "[deps]\nserde = { version = \"1\", on = true } # x", "=·k =·k \"1\"·s ,·q =·k true·n # x·c"),
    ("yaml", "on:\n  - push: main # x\n    n: 3", "on·n :·k push:·k main·s # x·c n:·k 3·n"),
    ("bash", "echo \"$HOME\" | grep -v x # y", "echo·f \"$HOME\"·s |·k grep·f -v·s x·s # y·c"),
    ("sql", "SELECT id FROM t WHERE a = 'b' -- c", "SELECT·k FROM·k WHERE·k =·k 'b'·s -- c·c"),
    ("css", ".a > b:hover { color: #fff; margin: 0 4px }", ".a·f >·k b·s :hover·f color·n :·k #fff·n margin·n :·k 0·n 4·n px·k"),
    ("html", "<a href=\"/x\">Two</a><!-- c -->", "a·s href·f =·k \"/x\"·s a·s <!-- c -->·c"),
    ("markdown", "# One\n**two** and *three* `four` [five](http://x)", "# One·b **two**·b *three*·i `four`·s [·l five·k ](http://x)·l"),
    ("diff", "@@ -1 +1 @@\n-one\n+two\n three", "-one·- +two·+"),
];

#[test]
fn each_language_has_its_colours() {
    for (lang, code, wants) in SAMPLES {
        assert_eq!(said(lang, code), *wants, "{lang}");
    }
    assert_eq!(said("text", "if this then that"), "");
    assert_eq!(said("RS", "let"), "let·k", "a file's ending, in any case");
}

/// Whatever is cut off, wherever: every run is of whole letters, none lies over another, and it ends.
#[test]
fn half_a_program_is_read_too() {
    for (lang, code, _) in SAMPLES {
        for cut in (0..=code.len()).filter(|i| code.is_char_boundary(*i)) {
            for half in [&code[..cut], &code[cut..]] {
                let mut from = 0;
                for (a, b, _) in read(lang, half) {
                    assert!(from <= a && a < b && half.get(a..b).is_some(), "{lang}: {half}");
                    from = b;
                }
            }
        }
    }
}

#[test]
fn a_yaml_value_of_other_spaces_is_read_past() {
    for code in ["a: \u{a0}", "a: foo\u{a0}", "a: [\u{a0}]", "a: \u{3000}\u{3000}", "- \u{3000}"] {
        let marks = read("yaml", code);
        assert!(marks.iter().all(|(a, b, _)| code.get(*a..*b).is_some()), "{code:?}");
    }
}

#[test]
fn a_text_too_long_to_colour_stays_plain() {
    let line = "let a = 1;\n";
    assert!(!read("rust", &line.repeat(LINES)).is_empty());
    assert!(read("rust", &line.repeat(LINES + 1)).is_empty());
    assert!(read("rust", &format!("let a = \"{}\";", "x".repeat(LINE))).is_empty());
}
