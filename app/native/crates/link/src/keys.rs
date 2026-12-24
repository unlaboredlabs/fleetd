//! Where a workspace's key is kept: the Mac's keychain or, on Linux, the desktop's keyring. Only on a Linux with no
//! keyring at all is it a file, which this user alone can read; one written then moves to the keyring once there is one.
//!
//! The items are this app's own (`sh.fleetd.native`), so today's app and this one never see each other's.
use std::path::{Path, PathBuf};
use std::sync::Arc;

use crate::model::{KeyStore, Trouble};
use crate::seal::Secret;

const SERVICE: &str = "sh.fleetd.native";

/// What `Keys` needs of the system's own store.
trait System {
    /// `Err(None)`: this computer has no such store.
    fn get(&self, id: &str) -> Result<Option<Secret>, Option<String>>;
    fn set(&self, id: &str, label: &str, key: &Secret) -> Result<(), Option<String>>;
    fn remove(&self, id: &str) -> Result<(), Option<String>>;
    fn there(&self) -> bool;
    /// Somewhere to put a key, unlocked.
    fn ready(&self) -> Result<(), Option<String>>;
}

/// This computer's own store; a test never sees it, and has files alone.
struct Own<'a>(platform::Store<'a>);

const HERE: Result<(), Option<String>> = if cfg!(test) { Err(None) } else { Ok(()) };

impl System for Own<'_> {
    fn get(&self, id: &str) -> Result<Option<Secret>, Option<String>> {
        HERE.and_then(|()| self.0.get(id))
    }
    fn set(&self, id: &str, label: &str, key: &Secret) -> Result<(), Option<String>> {
        HERE.and_then(|()| self.0.set(id, label, key))
    }
    fn remove(&self, id: &str) -> Result<(), Option<String>> {
        HERE.and_then(|()| self.0.remove(id))
    }
    fn there(&self) -> bool {
        HERE.is_ok() && self.0.there()
    }
    fn ready(&self) -> Result<(), Option<String>> {
        HERE.and_then(|()| self.0.ready())
    }
}

/// Hears that the system asks the person for its store's password, and that it no longer does.
pub type Asks = Arc<dyn Fn(bool) + Send + Sync>;

#[derive(Clone)]
pub struct Keys {
    dir: PathBuf,
    asks: Asks,
}

impl Keys {
    /// `dir`: the app's data folder, for the file where there is no keyring.
    pub fn new(dir: &Path, asks: Asks) -> Self {
        Keys {
            dir: dir.join("keys"),
            asks,
        }
    }

    fn system(&self) -> impl System {
        Own(platform::Store(&*self.asks))
    }

    /// A key can be kept now: the store is there and unlocked, or there is none. Asked before a code that works once
    /// is spent on a key with nowhere to go.
    pub fn ready(&self) -> Result<(), Trouble> {
        match self.system().ready() {
            Ok(()) | Err(None) => Ok(()),
            Err(Some(why)) => Err(Trouble {
                code: "keyring".into(),
                message: why,
                fix: Some("Unlock your keyring and try again.".into()),
            }),
        }
    }

    /// Where a key written now would go.
    pub fn store(&self) -> KeyStore {
        if self.system().there() {
            KeyStore::Keychain
        } else {
            KeyStore::File
        }
    }

    /// Where the key of `id` is kept.
    pub fn kept(&self, id: &str) -> KeyStore {
        if self.dir.join(id).exists() {
            KeyStore::File
        } else {
            KeyStore::Keychain
        }
    }

    pub fn get(&self, id: &str) -> Result<Option<Secret>, String> {
        self.get_of(&self.system(), id)
    }

    fn get_of(&self, system: &impl System, id: &str) -> Result<Option<Secret>, String> {
        let file = self.dir.join(id);
        match system.get(id) {
            Ok(Some(key)) => return Ok(Some(key)),
            Ok(None) => {}
            Err(Some(why)) => return Err(why),
            Err(None) => return Ok(read(&file)),
        }
        let kept = read(&file);
        if let Some(key) = &kept
            && system.set(id, SERVICE, key).is_ok()
        {
            let _ = std::fs::remove_file(file);
        }
        Ok(kept)
    }

    /// `label`: what the system's own list of keys calls it.
    pub fn set(&self, id: &str, label: &str, key: &Secret) -> Result<KeyStore, String> {
        self.set_of(&self.system(), id, label, key)
    }

    fn set_of(
        &self,
        system: &impl System,
        id: &str,
        label: &str,
        key: &Secret,
    ) -> Result<KeyStore, String> {
        let file = self.dir.join(id);
        match system.set(id, label, key) {
            Ok(()) => {
                let _ = std::fs::remove_file(file);
                Ok(KeyStore::Keychain)
            }
            Err(Some(why)) => Err(why),
            Err(None) => {
                crate::store::private_dir(&self.dir).map_err(|e| e.to_string())?;
                crate::store::write_whole(&file, key.bytes()).map_err(|e| e.to_string())?;
                Ok(KeyStore::File)
            }
        }
    }

    pub fn remove(&self, id: &str) {
        let _ = std::fs::remove_file(self.dir.join(id));
        let _ = self.system().remove(id);
    }
}

/// Takes a made-up key into this computer's store, back, and, unless `leave`, out of it again; what happened, in words.
pub fn check(leave: bool) -> String {
    const ID: &str = "keys-check";
    let keys = Keys::new(
        &std::env::temp_dir().join("fleetd-native-keys-check"),
        Arc::new(|_| {}),
    );
    let there = |k: Result<Option<Secret>, String>| k.map(|k| k.is_some());
    let made: Secret = "made-up, for a check".to_owned().into();
    let before = there(keys.get(ID));
    let kept = keys.set(ID, "fleetd native: a check", &made);
    let same = keys
        .get(ID)
        .map(|k| k.is_some_and(|k| k.bytes() == made.bytes()));
    let mut said = format!("there before: {before:?}, kept: {kept:?}, the same again: {same:?}");
    if !leave {
        keys.remove(ID);
        said += &format!(", there after: {:?}", there(keys.get(ID)));
    }
    said
}

fn read(file: &Path) -> Option<Secret> {
    let text = std::fs::read_to_string(file).ok()?;
    (!text.is_empty()).then(|| text.into())
}

#[cfg(target_os = "macos")]
mod platform {
    use security_framework::passwords as keychain;

    use super::{SERVICE, Secret, System};

    const NOT_FOUND: i32 = -25300;

    /// The keychain asks by itself, and doesn't say so.
    pub struct Store<'a>(#[expect(dead_code)] pub &'a dyn Fn(bool));

    impl System for Store<'_> {
        fn get(&self, id: &str) -> Result<Option<Secret>, Option<String>> {
            match keychain::get_generic_password(SERVICE, id) {
                Ok(bytes) => Ok(String::from_utf8(bytes).ok().map(Secret::from)),
                Err(e) if e.code() == NOT_FOUND => Ok(None),
                Err(e) => Err(Some(e.to_string())),
            }
        }
        fn set(&self, id: &str, _label: &str, key: &Secret) -> Result<(), Option<String>> {
            keychain::set_generic_password(SERVICE, id, key.bytes())
                .map_err(|e| Some(e.to_string()))
        }
        fn remove(&self, id: &str) -> Result<(), Option<String>> {
            keychain::delete_generic_password(SERVICE, id).map_err(|e| Some(e.to_string()))
        }
        fn there(&self) -> bool {
            true
        }
        fn ready(&self) -> Result<(), Option<String>> {
            Ok(())
        }
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::{SERVICE, Secret, System};
    use crate::keyring::{self, Keyring};

    pub struct Store<'a>(pub &'a dyn Fn(bool));

    fn attributes(id: &str) -> [(&str, &str); 2] {
        [("application", SERVICE), ("workspace", id)]
    }

    impl System for Store<'_> {
        fn get(&self, id: &str) -> Result<Option<Secret>, Option<String>> {
            keyring::words(Keyring::open(self.0).and_then(|mut k| k.get(&attributes(id))))
        }
        fn set(&self, id: &str, label: &str, key: &Secret) -> Result<(), Option<String>> {
            keyring::words(
                Keyring::open(self.0).and_then(|mut k| k.set(label, &attributes(id), key)),
            )
        }
        fn remove(&self, id: &str) -> Result<(), Option<String>> {
            keyring::words(Keyring::open(self.0).and_then(|mut k| k.remove(&attributes(id))))
        }
        fn there(&self) -> bool {
            Keyring::open(self.0).is_ok()
        }
        fn ready(&self) -> Result<(), Option<String>> {
            keyring::words(Keyring::open(self.0).and_then(|mut k| k.ready().map(drop)))
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::os::unix::fs::PermissionsExt;

    use super::*;
    use crate::store::tests::Temp;

    type Items = Vec<(String, Vec<u8>)>;
    /// `None`: no keyring. `Some(None)`: one that is locked.
    struct Fake(RefCell<Option<Option<Items>>>);

    impl Fake {
        fn with<T>(
            &self,
            f: impl FnOnce(&mut Vec<(String, Vec<u8>)>) -> T,
        ) -> Result<T, Option<String>> {
            match &mut *self.0.borrow_mut() {
                None => Err(None),
                Some(None) => Err(Some("locked".into())),
                Some(Some(all)) => Ok(f(all)),
            }
        }
    }

    impl System for Fake {
        fn get(&self, id: &str) -> Result<Option<Secret>, Option<String>> {
            self.with(|all| {
                let found = all.iter().find(|k| k.0 == id)?;
                Some(Secret::from(String::from_utf8(found.1.clone()).unwrap()))
            })
        }
        fn set(&self, id: &str, _: &str, key: &Secret) -> Result<(), Option<String>> {
            self.with(|all| all.push((id.into(), key.bytes().to_vec())))
        }
        fn remove(&self, id: &str) -> Result<(), Option<String>> {
            self.with(|all| all.retain(|k| k.0 != id))
        }
        fn there(&self) -> bool {
            self.0.borrow().is_some()
        }
        fn ready(&self) -> Result<(), Option<String>> {
            self.with(|_| ())
        }
    }

    #[test]
    fn a_file_only_without_a_keyring() {
        let temp = Temp::new("keys");
        let keys = Keys::new(&temp.0, Arc::new(|_| {}));
        let system = Fake(RefCell::new(None));
        let (key, file) = (Secret::new("made-up"), keys.dir.join("w1"));
        let bytes = |k: Result<Option<Secret>, String>| k.unwrap().map(|k| k.bytes().to_vec());

        assert_eq!(keys.set_of(&system, "w1", "x", &key), Ok(KeyStore::File));
        let mode = |p: &Path| p.metadata().unwrap().permissions().mode() & 0o777;
        assert_eq!((mode(&file), mode(&keys.dir)), (0o600, 0o700));
        assert_eq!(bytes(keys.get_of(&system, "w1")).unwrap(), b"made-up");

        // A keyring that is there and refuses is an error, never a file.
        system.0.replace(Some(None));
        assert!(keys.set_of(&system, "w2", "x", &key).is_err());
        assert!(!keys.dir.join("w2").exists() && keys.get_of(&system, "w1").is_err());

        // Once there is one, the file's key moves into it.
        system.0.replace(Some(Some(Vec::new())));
        assert_eq!(bytes(keys.get_of(&system, "w1")).unwrap(), b"made-up");
        assert!(!file.exists());
        assert_eq!(bytes(keys.get_of(&system, "w1")).unwrap(), b"made-up");
    }
}
