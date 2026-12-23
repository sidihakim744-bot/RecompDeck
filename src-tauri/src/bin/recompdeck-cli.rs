//! recompdeck-cli: validate a recomp's release folder (or its recomplauncher.json) with the
//! RecompDeck launcher's own checks, before you publish. The same checks the launcher's Developer
//! tools run (`devtools::validate_dir`), with no app, catalog or network: the folder is all there
//! is. Exit code 0 with no errors (warnings allowed), 1 with errors, 2 on a usage or IO error.

use recompdeck_lib::devtools::{validate_dir, Item, Report};
use std::path::{Path, PathBuf};
use std::process::ExitCode;

const NAME: &str = "recompdeck-cli";
const MANIFEST: &str = "recomplauncher.json";

/// What the command line asked for.
enum Cmd {
    Validate { path: PathBuf, json: bool },
    Help,
    Version,
}

fn usage() -> String {
    format!(
        "Validate a recomp's release with the RecompDeck launcher's own checks.\n\
         \n\
         USAGE:\n\
         \x20   {NAME} validate <path> [--json]\n\
         \n\
         ARGS:\n\
         \x20   <path>\x20   A release folder, or the path of its {MANIFEST}\n\
         \n\
         OPTIONS:\n\
         \x20   --json\x20       Print the full report as JSON\n\
         \x20   -h, --help\x20   Print this help\n\
         \x20   -V, --version\x20 Print the version\n\
         \n\
         EXIT CODES:\n\
         \x20   0\x20   No errors (warnings allowed): RecompDeck Ready\n\
         \x20   1\x20   Errors found: fix them, then validate again\n\
         \x20   2\x20   Usage or IO error\n"
    )
}

/// The command line, parsed by hand: `validate <path> [--json]`, `--help`, `--version`. An Err is
/// a usage error (exit 2); the message says what to fix.
fn parse_args(args: &[String]) -> Result<Cmd, String> {
    let mut it = args.iter();
    let Some(first) = it.next() else {
        return Err("what next? Try `recompdeck-cli validate <path>`, or --help.".into());
    };
    match first.as_str() {
        "--help" | "-h" => return Ok(Cmd::Help),
        "--version" | "-V" => return Ok(Cmd::Version),
        "validate" => {}
        other => return Err(format!("unknown command \"{other}\". Try `recompdeck-cli validate <path>`, or --help.")),
    }
    let mut path: Option<PathBuf> = None;
    let mut json = false;
    for a in it {
        match a.as_str() {
            "--json" => json = true,
            "--help" | "-h" => return Ok(Cmd::Help),
            other if other.starts_with('-') => return Err(format!("unknown option \"{other}\".")),
            other => {
                if path.is_some() {
                    return Err(format!("\"{other}\" is a second path: validate takes one."));
                }
                path = Some(PathBuf::from(other));
            }
        }
    }
    let Some(path) = path else {
        return Err("validate needs the path of a release folder, or of its recomplauncher.json.".into());
    };
    Ok(Cmd::Validate { path, json })
}

/// (errors, warnings): the report's items plus the file-level error, so the badge and the exit
/// code never miss a file that can't be read.
fn counts(r: &Report) -> (usize, usize) {
    let errors = r.items.iter().filter(|i| i.level == "err").count() + usize::from(!r.error.is_empty());
    let warnings = r.items.iter().filter(|i| i.level == "warn").count();
    (errors, warnings)
}

fn level_mark(i: &Item) -> &'static str {
    match i.level {
        "ok" => "ok",
        "warn" => "warn",
        _ => "error",
    }
}

/// The human report: the file checked, every item with its level marker and detail, then the
/// badge line.
fn render(r: &Report) -> String {
    let mut out = format!("Checking {}\n", r.file);
    if !r.error.is_empty() {
        out.push_str(&format!("  {:<5} {}\n", "error", r.error));
    }
    for i in &r.items {
        out.push_str(&format!("  {:<5} {}\n", level_mark(i), i.text));
        if !i.detail.is_empty() {
            out.push_str(&format!("        {}\n", i.detail));
        }
    }
    let (errors, warnings) = counts(r);
    out.push('\n');
    if errors == 0 {
        out.push_str(&format!("RecompDeck Ready: {warnings} warnings\n"));
    } else {
        out.push_str(&format!("RecompDeck not ready: {errors} errors, {warnings} warnings\n"));
    }
    out
}

/// A folder, or the path of its recomplauncher.json. Anything else is a usage error (exit 2).
fn release_dir(path: &Path) -> Result<PathBuf, String> {
    if path.is_dir() {
        return Ok(path.to_path_buf());
    }
    if path.is_file() && path.file_name().is_some_and(|n| n.eq_ignore_ascii_case(MANIFEST)) {
        return path.parent().map(Path::to_path_buf).ok_or_else(|| format!("\"{}\" has no folder.", path.display()));
    }
    Err(format!("\"{}\" isn't a folder or a {MANIFEST}.", path.display()))
}

fn run_validate(path: &Path, json: bool) -> ExitCode {
    let dir = match release_dir(path) {
        Ok(d) => d,
        Err(e) => {
            eprintln!("{NAME}: {e}");
            return ExitCode::from(2);
        }
    };
    let report = validate_dir(&dir);
    if json {
        match serde_json::to_string_pretty(&report) {
            Ok(text) => println!("{text}"),
            Err(e) => {
                eprintln!("{NAME}: the report can't be written as JSON: {e}");
                return ExitCode::from(2);
            }
        }
    } else {
        print!("{}", render(&report));
    }
    if counts(&report).0 > 0 {
        ExitCode::from(1)
    } else {
        ExitCode::SUCCESS
    }
}

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match parse_args(&args) {
        Ok(Cmd::Help) => {
            print!("{}", usage());
            ExitCode::SUCCESS
        }
        Ok(Cmd::Version) => {
            println!("{NAME} {}", env!("CARGO_PKG_VERSION"));
            ExitCode::SUCCESS
        }
        Ok(Cmd::Validate { path, json }) => run_validate(&path, json),
        Err(e) => {
            eprintln!("{NAME}: {e}");
            eprintln!();
            eprint!("{}", usage());
            ExitCode::from(2)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn args(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    fn report(items: Vec<Item>, error: &str) -> Report {
        Report {
            source: "folder",
            file: "rel/recomplauncher.json".into(),
            has_file: true,
            error: error.into(),
            level: 1,
            flow: "launch",
            caps: vec![],
            items,
            converted: None,
        }
    }

    fn item(level: &'static str, text: &str) -> Item {
        Item { level, text: text.into(), detail: String::new() }
    }

    #[test]
    fn validate_takes_a_path_and_an_optional_flag() {
        assert!(matches!(parse_args(&args(&["validate", "rel"])), Ok(Cmd::Validate { path, json: false }) if path == PathBuf::from("rel")));
        assert!(matches!(parse_args(&args(&["validate", "--json", "rel"])), Ok(Cmd::Validate { json: true, .. })));
        assert!(matches!(parse_args(&args(&["validate", "rel", "--json"])), Ok(Cmd::Validate { json: true, .. })));
    }

    #[test]
    fn help_and_version_need_no_path() {
        assert!(matches!(parse_args(&args(&["--help"])), Ok(Cmd::Help)));
        assert!(matches!(parse_args(&args(&["-h"])), Ok(Cmd::Help)));
        assert!(matches!(parse_args(&args(&["--version"])), Ok(Cmd::Version)));
        assert!(matches!(parse_args(&args(&["validate", "--help"])), Ok(Cmd::Help)));
    }

    #[test]
    fn a_missing_path_or_an_unknown_word_is_a_usage_error() {
        assert!(parse_args(&args(&[])).is_err());
        assert!(parse_args(&args(&["validate"])).is_err());
        assert!(parse_args(&args(&["validate", "a", "b"])).is_err());
        assert!(parse_args(&args(&["validate", "a", "--jsonn"])).is_err());
        assert!(parse_args(&args(&["check", "a"])).is_err());
    }

    #[test]
    fn render_badges_ready_when_no_errors() {
        let r = report(vec![item("ok", "Format 1"), item("warn", "No \"saves\"")], "");
        let out = render(&r);
        assert!(out.contains("Checking rel/recomplauncher.json"), "{out}");
        assert!(out.contains("ok    Format 1"), "{out}");
        assert!(out.contains("warn  No \"saves\""), "{out}");
        assert!(out.contains("RecompDeck Ready: 1 warnings"), "{out}");
        assert!(!out.contains("not ready"), "{out}");
    }

    #[test]
    fn render_says_not_ready_with_errors() {
        let r = report(vec![item("err", "\"start.program\" is empty")], "");
        let out = render(&r);
        assert!(out.contains("error \"start.program\" is empty"), "{out}");
        assert!(out.contains("RecompDeck not ready: 1 errors, 0 warnings"), "{out}");
    }

    #[test]
    fn a_file_that_cant_be_read_counts_as_an_error() {
        let r = report(vec![], "It isn't valid JSON: expected value at line 1 column 3.");
        let (errors, warnings) = counts(&r);
        assert_eq!((errors, warnings), (1, 0));
        let out = render(&r);
        assert!(out.contains("RecompDeck not ready: 1 errors"), "{out}");
    }

    #[test]
    fn only_a_folder_or_a_recomplauncher_json_is_a_release() {
        let dir = std::env::temp_dir().join(format!("rl-cli-dir-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(MANIFEST), "{}").unwrap();
        std::fs::write(dir.join("other.json"), "{}").unwrap();
        assert_eq!(release_dir(&dir), Ok(dir.clone()));
        assert_eq!(release_dir(&dir.join(MANIFEST)), Ok(dir.clone()));
        assert!(release_dir(&dir.join("other.json")).is_err());
        assert!(release_dir(&dir.join("nope")).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }
}