//! Smart Recomp Engine readiness: turns what the launcher knows about a game into
//! the seven checklist steps, one progress value and one next action.
//!
//! Pure data only. Details carry raw values (tags, versions, file names, reasons)
//! so the UI builds the sentences and the buttons from them.

use serde::Serialize;

/// The checklist always has these seven steps, in this order.
const STEP_COUNT: usize = 7;

/// Only the first few missing file names are shown; the rest are counted.
const MISSING_SHOWN: usize = 5;

/// A game that is not installed yet never shows more than this much progress.
const NOT_INSTALLED_CAP: u8 = 20;

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Step {
    /// "installed" | "version" | "copy" | "files" | "setup" | "disk" | "verify"
    pub key: &'static str,
    /// "ok" | "todo" | "warn" | "busy" | "error"
    pub state: &'static str,
    /// Raw data only; an empty detail is left out of the JSON.
    #[serde(skip_serializing_if = "String::is_empty")]
    pub detail: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Job {
    pub phase: String,
    pub pct: u8,
}

#[derive(Clone, Debug, Default)]
pub struct Facts {
    pub installed: bool,
    pub installed_tag: String,
    /// Non-empty when an update or build is available.
    pub latest_tag: String,
    pub updatable: bool,
    /// "verified" | "metadata" | "none" | "not_needed" | "unchecked"
    pub copy_state: String,
    pub copy_detail: String,
    pub files_total: usize,
    pub files_found: usize,
    pub missing_files: Vec<String>,
    pub setup_ready: bool,
    /// setup_state::Status reason ("copy", "files", "rebuild", "build_missing", ...)
    pub setup_reason: String,
    pub setup_detail: String,
    /// Installed after it was last built, so the build has to run again.
    pub setup_changed: bool,
    /// None = unknown (never blocks), Some(false) = not enough room.
    pub disk_ok: Option<bool>,
    pub disk_detail: String,
    pub job: Option<Job>,
    /// The launcher checks the files before launch.
    pub verify: bool,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
pub struct Readiness {
    pub ready: bool,
    /// 0..=100
    pub progress: u8,
    /// "install" | "update" | "copy" | "setup" | "play" | "wait" | "fix"
    pub action: &'static str,
    pub steps: Vec<Step>,
    pub missing: Vec<String>,
    pub update_available: bool,
}

pub fn build(f: &Facts) -> Readiness {
    let steps = vec![
        step_installed(f),
        step_version(f),
        step_copy(f),
        step_files(f),
        step_setup(f),
        step_disk(f),
        step_verify(f),
    ];

    let update_available = update_available(f);
    let copy_todo = steps[2].state == "todo";
    let files_todo = steps[3].state == "todo";
    let setup_ok = steps[4].state == "ok";
    let disk_blocked = f.disk_ok == Some(false);
    let running = f.job.is_some();

    let ready = f.installed && !running && !disk_blocked && !copy_todo && !files_todo && setup_ok;
    let action = pick_action(f, copy_todo, files_todo);
    let progress = progress(f, &steps);

    Readiness {
        ready,
        progress,
        action,
        steps,
        missing: f.missing_files.clone(),
        update_available,
    }
}

fn step(key: &'static str, state: &'static str, detail: String) -> Step {
    Step { key, state, detail }
}

fn step_installed(f: &Facts) -> Step {
    if f.installed {
        return step("installed", "ok", f.installed_tag.clone());
    }
    step("installed", "todo", String::new())
}

fn step_version(f: &Facts) -> Step {
    if update_available(f) || f.updatable && !f.latest_tag.is_empty() {
        return step("version", "warn", f.latest_tag.clone());
    }
    if f.installed {
        return step("version", "ok", f.installed_tag.clone());
    }
    step("version", "todo", String::new())
}

fn step_copy(f: &Facts) -> Step {
    // A game with no original files has nothing to copy.
    let copy_state = if f.copy_state.is_empty() && f.files_total == 0 {
        "not_needed"
    } else {
        f.copy_state.as_str()
    };
    match copy_state {
        "verified" | "not_needed" => step("copy", "ok", String::new()),
        "metadata" => step("copy", "warn", f.copy_detail.clone()),
        "none" => step("copy", "todo", f.copy_detail.clone()),
        _ => step("copy", "todo", String::new()),
    }
}

fn step_files(f: &Facts) -> Step {
    let incomplete = !f.missing_files.is_empty() || f.files_found < f.files_total;
    if incomplete {
        return step("files", "todo", missing_detail(&f.missing_files));
    }
    let detail = if f.files_total > 0 {
        format!("{}/{}", f.files_found, f.files_total)
    } else {
        String::new()
    };
    step("files", "ok", detail)
}

fn missing_detail(missing: &[String]) -> String {
    let shown = missing
        .iter()
        .take(MISSING_SHOWN)
        .cloned()
        .collect::<Vec<String>>()
        .join(", ");
    let hidden = missing.len().saturating_sub(MISSING_SHOWN);
    if hidden > 0 {
        return format!("{shown} +{hidden}");
    }
    shown
}

fn step_setup(f: &Facts) -> Step {
    if f.setup_ready && !f.setup_changed {
        return step("setup", "ok", String::new());
    }
    // The reason stays visible so the player knows why the setup runs again.
    let detail = if f.setup_detail.is_empty() {
        f.setup_reason.clone()
    } else {
        f.setup_detail.clone()
    };
    step("setup", "todo", detail)
}

fn step_disk(f: &Facts) -> Step {
    match f.disk_ok {
        Some(false) => {
            let detail = if f.disk_detail.is_empty() {
                "disk".to_string()
            } else {
                f.disk_detail.clone()
            };
            step("disk", "error", detail)
        }
        Some(true) => step("disk", "ok", f.disk_detail.clone()),
        // An unknown disk state never blocks the player.
        None => step("disk", "ok", String::new()),
    }
}

fn step_verify(f: &Facts) -> Step {
    if f.verify {
        return step("verify", "ok", String::new());
    }
    step("verify", "warn", String::new())
}

fn update_available(f: &Facts) -> bool {
    f.updatable && !f.latest_tag.is_empty() && f.latest_tag != f.installed_tag
}

fn pick_action(f: &Facts, copy_todo: bool, files_todo: bool) -> &'static str {
    if f.job.is_some() {
        return "wait";
    }
    if !f.installed {
        return "install";
    }
    if f.disk_ok == Some(false) {
        return "fix";
    }
    // Copying the original files is the single action that fixes both the copy and files steps.
    if copy_todo || files_todo {
        return "copy";
    }
    if !f.setup_ready || f.setup_changed {
        return "setup";
    }
    // An available update never holds back Play; the UI offers it separately.
    "play"
}

fn progress(f: &Facts, steps: &[Step]) -> u8 {
    if let Some(job) = &f.job {
        return job.pct.min(100);
    }

    let mut ok_count = 0;
    for step in steps {
        if step.state != "ok" {
            continue;
        }
        // An available update is not a passing version check.
        if step.key == "version" && f.updatable {
            continue;
        }
        ok_count += 1;
    }

    let pct = ((ok_count as f64 / STEP_COUNT as f64) * 100.0).round() as u8;
    if f.installed {
        return pct;
    }
    pct.min(NOT_INSTALLED_CAP)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ready_facts() -> Facts {
        Facts {
            installed: true,
            installed_tag: "v1.0".to_string(),
            latest_tag: String::new(),
            updatable: false,
            copy_state: "verified".to_string(),
            copy_detail: String::new(),
            files_total: 10,
            files_found: 10,
            missing_files: Vec::new(),
            setup_ready: true,
            setup_reason: String::new(),
            setup_detail: String::new(),
            setup_changed: false,
            disk_ok: Some(true),
            disk_detail: String::new(),
            job: None,
            verify: true,
        }
    }

    fn step_of<'a>(r: &'a Readiness, key: &str) -> &'a Step {
        r.steps
            .iter()
            .find(|s| s.key == key)
            .expect("step should exist")
    }

    #[test]
    fn always_seven_steps_in_order() {
        let r = build(&Facts::default());
        let keys: Vec<&str> = r.steps.iter().map(|s| s.key).collect();
        assert_eq!(
            keys,
            [
                "installed", "version", "copy", "files", "setup", "disk", "verify"
            ]
        );
    }

    #[test]
    fn ready_game_plays() {
        let r = build(&ready_facts());
        assert!(r.ready);
        assert_eq!(r.action, "play");
        assert_eq!(r.progress, 100);
        assert!(!r.update_available);
        assert!(r.missing.is_empty());
        for step in &r.steps {
            assert_eq!(step.state, "ok", "step {} should be ok", step.key);
        }
        assert_eq!(step_of(&r, "installed").detail, "v1.0");
        assert_eq!(step_of(&r, "version").detail, "v1.0");
        assert_eq!(step_of(&r, "files").detail, "10/10");
    }

    #[test]
    fn fresh_install_asks_to_install() {
        let f = Facts {
            verify: true,
            ..Facts::default()
        };
        let r = build(&f);
        assert!(!r.ready);
        assert_eq!(r.action, "install");
        assert_eq!(step_of(&r, "installed").state, "todo");
        assert_eq!(step_of(&r, "version").state, "todo");
        assert_eq!(step_of(&r, "copy").state, "ok");
        assert_eq!(step_of(&r, "files").state, "ok");
        assert_eq!(step_of(&r, "setup").state, "todo");
        // Four checks pass, but a game that is not installed is capped at 20.
        assert_eq!(r.progress, 20);
    }

    #[test]
    fn metadata_copy_warns_but_is_ready() {
        let f = Facts {
            copy_state: "metadata".to_string(),
            copy_detail: "Game (USA).nsp".to_string(),
            ..ready_facts()
        };
        let r = build(&f);
        assert!(r.ready);
        assert_eq!(r.action, "play");
        let copy = step_of(&r, "copy");
        assert_eq!(copy.state, "warn");
        assert_eq!(copy.detail, "Game (USA).nsp");
        // Six of seven steps pass; the warn does not count.
        assert_eq!(r.progress, 86);
    }

    #[test]
    fn copy_none_selects_copy() {
        let f = Facts {
            copy_state: "none".to_string(),
            copy_detail: "Game (USA).iso".to_string(),
            ..ready_facts()
        };
        let r = build(&f);
        assert!(!r.ready);
        assert_eq!(r.action, "copy");
        let copy = step_of(&r, "copy");
        assert_eq!(copy.state, "todo");
        assert_eq!(copy.detail, "Game (USA).iso");
    }

    #[test]
    fn copy_unchecked_selects_copy() {
        let f = Facts {
            copy_state: "unchecked".to_string(),
            ..ready_facts()
        };
        let r = build(&f);
        assert!(!r.ready);
        assert_eq!(r.action, "copy");
        assert_eq!(step_of(&r, "copy").state, "todo");
    }

    #[test]
    fn empty_copy_state_needs_copy_when_there_are_files() {
        let f = Facts {
            copy_state: String::new(),
            ..ready_facts()
        };
        let r = build(&f);
        assert_eq!(step_of(&r, "copy").state, "todo");
    }

    #[test]
    fn missing_files_select_copy() {
        let f = Facts {
            missing_files: vec!["a.nsp".to_string(), "b.nsp".to_string()],
            files_found: 8,
            files_total: 10,
            ..ready_facts()
        };
        let r = build(&f);
        assert!(!r.ready);
        assert_eq!(r.action, "copy");
        let files = step_of(&r, "files");
        assert_eq!(files.state, "todo");
        assert_eq!(files.detail, "a.nsp, b.nsp");
        assert_eq!(r.missing, vec!["a.nsp".to_string(), "b.nsp".to_string()]);
        // Six of the seven steps pass; only the files step is todo.
        assert_eq!(r.progress, 86);
    }

    #[test]
    fn missing_files_are_capped_at_five_names() {
        let names = [
            "a.nsp", "b.nsp", "c.nsp", "d.nsp", "e.nsp", "f.nsp", "g.nsp",
        ];
        let f = Facts {
            missing_files: names.iter().map(|n| n.to_string()).collect(),
            files_found: 3,
            files_total: 10,
            ..ready_facts()
        };
        let r = build(&f);
        assert_eq!(
            step_of(&r, "files").detail,
            "a.nsp, b.nsp, c.nsp, d.nsp, e.nsp +2"
        );
    }

    #[test]
    fn short_files_count_selects_copy() {
        let f = Facts {
            files_found: 9,
            files_total: 10,
            ..ready_facts()
        };
        let r = build(&f);
        assert_eq!(step_of(&r, "files").state, "todo");
        assert_eq!(r.action, "copy");
    }

    #[test]
    fn setup_rebuild_selects_setup() {
        let f = Facts {
            setup_ready: false,
            setup_reason: "rebuild".to_string(),
            ..ready_facts()
        };
        let r = build(&f);
        assert!(!r.ready);
        assert_eq!(r.action, "setup");
        let setup = step_of(&r, "setup");
        assert_eq!(setup.state, "todo");
        assert_eq!(setup.detail, "rebuild");
        assert_eq!(r.progress, 86);
    }

    #[test]
    fn setup_detail_replaces_reason() {
        let f = Facts {
            setup_ready: false,
            setup_reason: "rebuild".to_string(),
            setup_detail: "Building the game".to_string(),
            ..ready_facts()
        };
        let r = build(&f);
        assert_eq!(step_of(&r, "setup").detail, "Building the game");
    }

    #[test]
    fn setup_changed_rebuilds_even_when_ready() {
        let f = Facts {
            setup_ready: true,
            setup_changed: true,
            setup_reason: "rebuild".to_string(),
            ..ready_facts()
        };
        let r = build(&f);
        assert!(!r.ready);
        assert_eq!(r.action, "setup");
        let setup = step_of(&r, "setup");
        assert_eq!(setup.state, "todo");
        assert_eq!(setup.detail, "rebuild");
    }

    #[test]
    fn update_available_warns_version_but_plays() {
        let f = Facts {
            latest_tag: "v2.0".to_string(),
            updatable: true,
            ..ready_facts()
        };
        let r = build(&f);
        assert!(r.ready);
        assert_eq!(r.action, "play");
        assert!(r.update_available);
        let version = step_of(&r, "version");
        assert_eq!(version.state, "warn");
        assert_eq!(version.detail, "v2.0");
        // The version step does not count while an update is waiting.
        assert_eq!(r.progress, 86);
    }

    #[test]
    fn same_latest_tag_is_not_an_update() {
        let f = Facts {
            latest_tag: "v1.0".to_string(),
            updatable: true,
            ..ready_facts()
        };
        let r = build(&f);
        assert!(!r.update_available);
    }

    #[test]
    fn running_job_waits_and_uses_pct() {
        let f = Facts {
            job: Some(Job {
                phase: "copy".to_string(),
                pct: 40,
            }),
            ..ready_facts()
        };
        let r = build(&f);
        assert!(!r.ready);
        assert_eq!(r.action, "wait");
        assert_eq!(r.progress, 40);
        assert_eq!(r.steps.len(), 7);
    }

    #[test]
    fn job_pct_is_capped_at_100() {
        let f = Facts {
            job: Some(Job {
                phase: "verify".to_string(),
                pct: 150,
            }),
            ..ready_facts()
        };
        let r = build(&f);
        assert_eq!(r.progress, 100);
    }

    #[test]
    fn job_wins_over_install() {
        let f = Facts {
            job: Some(Job {
                phase: "download".to_string(),
                pct: 10,
            }),
            ..Facts::default()
        };
        let r = build(&f);
        assert_eq!(r.action, "wait");
        assert_eq!(r.progress, 10);
    }

    #[test]
    fn disk_full_selects_fix_and_blocks_ready() {
        let f = Facts {
            disk_ok: Some(false),
            disk_detail: "3 GB free".to_string(),
            ..ready_facts()
        };
        let r = build(&f);
        assert!(!r.ready);
        assert_eq!(r.action, "fix");
        let disk = step_of(&r, "disk");
        assert_eq!(disk.state, "error");
        assert_eq!(disk.detail, "3 GB free");
        assert_eq!(r.progress, 86);
    }

    #[test]
    fn disk_full_without_detail_uses_fallback() {
        let f = Facts {
            disk_ok: Some(false),
            disk_detail: String::new(),
            ..ready_facts()
        };
        let r = build(&f);
        assert_eq!(step_of(&r, "disk").detail, "disk");
    }

    #[test]
    fn disk_unknown_never_blocks() {
        let f = Facts {
            disk_ok: None,
            ..ready_facts()
        };
        let r = build(&f);
        assert!(r.ready);
        assert_eq!(r.action, "play");
        // verify passes here, so all seven steps are ok.
        assert_eq!(r.progress, 100);
    }

    #[test]
    fn verify_off_warns_but_does_not_block() {
        let f = Facts {
            verify: false,
            ..ready_facts()
        };
        let r = build(&f);
        assert!(r.ready);
        assert_eq!(r.action, "play");
        let verify = step_of(&r, "verify");
        assert_eq!(verify.state, "warn");
        assert_eq!(r.progress, 86);
    }

    #[test]
    fn empty_detail_is_not_serialized() {
        let r = build(&ready_facts());
        let json = serde_json::to_string(step_of(&r, "copy")).unwrap();
        assert!(!json.contains("detail"));
        let json = serde_json::to_string(step_of(&r, "installed")).unwrap();
        assert!(json.contains("\"detail\":\"v1.0\""));
    }
}
