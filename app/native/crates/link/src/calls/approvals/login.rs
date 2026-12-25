//! What a sign-in card holds and sends. The same rules as `app/desktop/src/renderer/screens/inline/request.ts`; the
//! workspace checks an authenticator secret again (fleetd/src/hub/vault/fields.ts).

use super::SignInField::{self, Otp, Password, Username};
use crate::json::quote;
use crate::seal::Secret;

/// It asks only for a one-time code: the step after a password.
pub fn code_only(fields: &[SignInField]) -> bool {
    fields == [Otp]
}

/// The fields to show: a login is its name and password together, so the vault keeps it whole, and the code when the
/// page shows one.
pub fn asks(fields: &[SignInField]) -> &'static [SignInField] {
    match fields.contains(&Otp) {
        _ if code_only(fields) => &[Otp],
        true => &[Username, Password, Otp],
        false => &[Username, Password],
    }
}

/// The fields as they are typed, `totp` the login's authenticator secret.
#[derive(Clone, Copy, Default)]
pub struct Typed<'a> {
    pub username: &'a str,
    pub password: &'a str,
    pub otp: &'a str,
    pub totp: &'a str,
}

impl<'a> Typed<'a> {
    fn of(self, field: &SignInField) -> &'a str {
        match field {
            Username => self.username,
            Password => self.password,
            Otp => self.otp,
            SignInField::Other(_) => "",
        }
    }

    /// Every asked field is there (the code may be left out when the authenticator secret makes it), and the secret,
    /// when there is one, makes codes.
    pub fn ready(self, asks: &[SignInField]) -> bool {
        let secret = !self.totp.trim().is_empty();
        authenticator_problem(self.totp).is_none()
            && asks
                .iter()
                .all(|f| !self.of(f).trim().is_empty() || (*f == Otp && secret))
    }

    /// Whether the vault keeps it: a code's form saves nothing but the secret, so exactly when there is one.
    pub fn saves(self, asks: &[SignInField], keep: bool) -> bool {
        if code_only(asks) {
            !self.totp.trim().is_empty()
        } else {
            keep
        }
    }
}

/// A sign-in on its way: the JSON the workspace opens, which is wiped as every secret is.
#[derive(Debug)]
pub struct Login(pub(super) Secret);

impl Login {
    pub fn typed(asks: &[SignInField], typed: Typed<'_>) -> Self {
        let secret = typed.totp.trim();
        let fields = asks.iter().map(|f| (f.as_str(), typed.of(f)));
        Self::object(
            &fields
                .chain((!secret.is_empty()).then_some(("totp", secret)))
                .collect::<Vec<_>>(),
        )
    }

    /// The team vault's login `item`, and the code its site asks for besides.
    pub fn picked(item: &str, code: Option<&str>) -> Self {
        let fields = [("onePasswordItemId", item)]
            .into_iter()
            .chain(code.map(|c| ("otp", c)));
        Self::object(&fields.collect::<Vec<_>>())
    }

    fn object(fields: &[(&str, &str)]) -> Self {
        // Room for the longest it can get, so it never moves and leaves a copy behind.
        let mut json = String::with_capacity(
            2 + fields
                .iter()
                .map(|(k, v)| k.len() + v.len() * 6 + 6)
                .sum::<usize>(),
        );
        for (i, (key, value)) in fields.iter().enumerate() {
            json.push(if i == 0 { '{' } else { ',' });
            quote(&mut json, key);
            json.push(':');
            quote(&mut json, value);
        }
        json.push('}');
        Self(Secret::from(json))
    }
}

const NO_LINK: &str = "That isn't an otpauth:// link.";

/// Why an authenticator secret won't make codes; none when it will, or when nothing was typed. It is the setup key a
/// site shows (base32, at least 16 letters) or the `otpauth://totp/` link its QR code holds.
pub fn authenticator_problem(text: &str) -> Option<&'static str> {
    let typed: String = text.chars().filter(|c| !c.is_whitespace()).collect();
    if typed.is_empty() {
        return None;
    }
    let link = typed
        .get(..8)
        .filter(|s| s.eq_ignore_ascii_case("otpauth:"))
        .map(|_| &typed[8..]);
    let key = match link.map(link_key) {
        Some(Err(problem)) => return Some(problem),
        Some(Ok(key)) => key,
        None => typed,
    };
    let key = key.to_uppercase().replace(['=', '-'], "");
    if !key.bytes().all(|b| matches!(b, b'A'..=b'Z' | b'2'..=b'7')) {
        return Some(
            "A setup key has letters A to Z and digits 2 to 7 only. Copy it again from the site.",
        );
    }
    (key.len() < 16)
        .then_some("That setup key is too short: a site's has at least 16 letters and digits.")
}

/// The key in what follows `otpauth:`.
fn link_key(rest: &str) -> Result<String, &'static str> {
    let rest = rest
        .strip_prefix("//")
        .ok_or(NO_LINK)?
        .split('#')
        .next()
        .unwrap_or_default();
    let (path, query) = rest.split_once('?').unwrap_or((rest, ""));
    match path
        .split('/')
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase()
        .as_str()
    {
        "totp" => {}
        "hotp" => {
            return Err(
                "That link is for counted codes, not timed ones: fleetd makes timed codes.",
            );
        }
        _ => return Err(NO_LINK),
    }
    let param = |name: &str| {
        let pairs = query
            .split('&')
            .map(|p| p.split_once('=').unwrap_or((p, "")));
        pairs
            .into_iter()
            .find(|(k, _)| decoded(k) == name)
            .map(|(_, v)| decoded(v))
    };
    let algorithm = param("algorithm").map(|a| a.to_ascii_lowercase());
    if !matches!(
        algorithm.as_deref(),
        None | Some("sha1" | "sha256" | "sha512")
    ) {
        return Err("That link's codes use an algorithm other than SHA1, SHA256 or SHA512.");
    }
    let number = |name, usual: f64| param(name).map_or(usual, |n| n.parse().unwrap_or(0.0));
    if ![6.0, 7.0, 8.0].contains(&number("digits", 6.0))
        || !(10.0..=120.0).contains(&number("period", 30.0))
    {
        return Err("That link's codes have a length or period fleetd can't make.");
    }
    Ok(param("secret").unwrap_or_default())
}

/// A query's word without its percent signs.
pub(crate) fn decoded(text: &str) -> String {
    let mut out = Vec::with_capacity(text.len());
    let mut bytes = text.bytes();
    while let Some(b) = bytes.next() {
        let hex = |b: Option<u8>| (b? as char).to_digit(16);
        let mut ahead = bytes.clone();
        match (b, hex(ahead.next()), hex(ahead.next())) {
            (b'%', Some(high), Some(low)) => {
                out.push((high * 16 + low) as u8);
                bytes = ahead;
            }
            (b'+', ..) => out.push(b' '),
            _ => out.push(b),
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asks_for_a_login_whole() {
        assert_eq!(asks(&[Password]), [Username, Password]);
        assert_eq!(asks(&[Otp, Username]), [Username, Password, Otp]);
        assert_eq!(asks(&[Otp]), [Otp]);
    }

    #[test]
    fn says_why_an_authenticator_secret_makes_no_codes() {
        let good = [
            "",
            "  ",
            "jbsw y3dp ehpk 3pxp",
            "JBSW-Y3DP-EHPK-3PXP==",
            "OTPAUTH://TOTP/Shop:me?issuer=Shop&secret=JBSWY3DPEHPK3PXP&digits=8&period=60&algorithm=SHA256",
        ];
        for text in good {
            assert_eq!(authenticator_problem(text), None, "{text}");
        }
        let bad = [
            ("JBSWY3DPEHPK", "too short"),
            ("JBSWY3DPEHPK3PX1", "letters A to Z"),
            ("ééééééééé", "letters A to Z"),
            ("otpauth:", "isn't an otpauth"),
            (
                "otpauth://steam/x?secret=JBSWY3DPEHPK3PXP",
                "isn't an otpauth",
            ),
            ("otpauth://hotp/x?secret=JBSWY3DPEHPK3PXP", "counted codes"),
            (
                "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&algorithm=md5",
                "algorithm",
            ),
            (
                "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&digits=5",
                "length or period",
            ),
            (
                "otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&period=",
                "length or period",
            ),
            ("otpauth://totp/x", "too short"),
        ];
        for (text, why) in bad {
            assert!(
                authenticator_problem(text).is_some_and(|p| p.contains(why)),
                "{text}"
            );
        }
    }

    #[test]
    fn is_sent_once_whole() {
        let login = Typed {
            username: "ada",
            password: "p",
            ..Typed::default()
        };
        let asked = asks(&[Username, Password, Otp]);
        assert!(login.ready(asks(&[Password])) && !login.ready(asked));
        assert!(
            !Typed {
                password: " ",
                ..login
            }
            .ready(asks(&[Password]))
        );
        let secret = Typed {
            totp: "JBSWY3DPEHPK3PXP",
            ..login
        };
        assert!(
            secret.ready(asked)
                && !Typed {
                    totp: "short",
                    ..login
                }
                .ready(asked)
        );
        assert!(!login.saves(asked, false) && login.saves(asked, true));
        assert!(!login.saves(&[Otp], true) && secret.saves(&[Otp], false));
    }

    #[test]
    fn sends_what_the_workspace_reads() {
        let typed = Typed {
            username: "ada\"",
            password: "é\n",
            otp: "",
            totp: " KEY ",
        };
        let sent = |login: Login| String::from_utf8(login.0.bytes().to_vec()).unwrap();
        let all = Login::typed(&[Username, Password, Otp], typed);
        assert!(!format!("{all:?}").contains("ada"));
        assert_eq!(
            sent(all),
            r#"{"username":"ada\"","password":"é\n","otp":"","totp":"KEY"}"#
        );
        assert_eq!(
            sent(Login::typed(
                &[Otp],
                Typed {
                    otp: "1",
                    ..Typed::default()
                }
            )),
            r#"{"otp":"1"}"#
        );
        assert_eq!(
            sent(Login::picked("i1", None)),
            r#"{"onePasswordItemId":"i1"}"#
        );
        assert_eq!(
            sent(Login::picked("i1", Some("2"))),
            r#"{"onePasswordItemId":"i1","otp":"2"}"#
        );
    }
}
