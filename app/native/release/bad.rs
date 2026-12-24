//! A build that answers as it should when it is tried and doesn't work when it is opened (`try.py`).
use std::io::Write;
use std::time::Duration;

fn main() {
    if std::env::args().any(|a| a == "try") {
        println!("{}", env!("BAD_VERSION"));
        return;
    }
    let say = |word: String| {
        let file = std::env::var_os("FLEETD_NATIVE_READY").unwrap();
        let mut file = std::fs::File::options().append(true).create(true).open(file).unwrap();
        writeln!(file, "{word}").unwrap();
    };
    match env!("BAD_HOW") {
        // No window: gone at once.
        "dies" => std::process::exit(1),
        // A window, and then it falls over.
        "falls" => {
            say(format!("pid {}", std::process::id()));
            say("ready".into());
            std::thread::sleep(Duration::from_secs(3));
            std::process::abort();
        }
        // Neither a window nor an end.
        _ => {
            say(format!("pid {}", std::process::id()));
            std::thread::sleep(Duration::from_secs(600));
        }
    }
}
