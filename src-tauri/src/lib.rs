use std::io::Read;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use serde::Serialize;
use tauri::{Emitter, State, Window};

// One live rsync child, shared so the `cancel` command can kill it.
// Arc-wrapped so the inner handle can be cloned out and moved into
// spawn_blocking (State<'_, _> itself is not 'static).
#[derive(Default, Clone)]
struct RunState(Arc<Mutex<Option<Child>>>);

// Structured progress flushed to the frontend at most every FLUSH_MS.
// Mirrors --info=progress2, e.g.:
//   "  1,234,567  42%  10.50MB/s  0:00:05 (xfr#5, to-chk=12/345)"
#[derive(Clone, Default, Serialize)]
struct Progress {
    percent: f64,
    speed: String,
    eta: String,
    files: String, // "done/total" derived from to-chk=rem/total
}

const FLUSH_MS: u64 = 250;

// Parse a progress2 line. None if it isn't a progress line (no '%').
fn parse_progress(line: &str) -> Option<Progress> {
    let toks: Vec<&str> = line.split_whitespace().collect();
    let pct_i = toks.iter().position(|t| t.ends_with('%'))?;
    let percent = toks[pct_i].trim_end_matches('%').parse::<f64>().ok()?;
    let speed = toks.get(pct_i + 1).filter(|s| s.ends_with("/s")).map_or(String::new(), |s| s.to_string());
    let eta = toks.get(pct_i + 2).filter(|s| s.contains(':')).map_or(String::new(), |s| s.to_string());
    let files = toks.iter().find_map(|t| {
        let nums = t.strip_prefix("to-chk=").or_else(|| t.strip_prefix("ir-chk="))?;
        let (rem, total) = nums.trim_end_matches(')').split_once('/')?;
        let rem = rem.parse::<u64>().ok()?;
        let total = total.parse::<u64>().ok()?;
        Some(format!("{}/{}", total.saturating_sub(rem), total))
    }).unwrap_or_default();
    Some(Progress { percent, speed, eta, files })
}

#[tauri::command]
async fn run_rsync(
    window: Window,
    state: State<'_, RunState>,
    args: Vec<String>,
    src: String,
    dst: String,
) -> Result<i32, String> {
    if src.trim().is_empty() || dst.trim().is_empty() {
        return Err("Source and destination must not be empty.".into());
    }
    // Local source must exist (remote paths contain ':' and are skipped).
    if !src.contains(':') && !Path::new(&src).exists() {
        return Err(format!("Source path does not exist: {src}"));
    }

    let mut cmd = Command::new("rsync");
    cmd.arg("--info=progress2"); // always, so progress works regardless of flags
    cmd.args(&args);
    cmd.arg(&src).arg(&dst);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());

    // Spawn synchronously so a spawn failure (e.g. rsync missing) surfaces to
    // the UI immediately, before we hand off to the blocking task.
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            "rsync is not installed or not in PATH.".to_string()
        } else {
            format!("Failed to start rsync: {e}")
        }
    })?;

    let mut stdout = child.stdout.take().ok_or("Failed to capture stdout")?;
    let stderr = child.stderr.take().ok_or("Failed to capture stderr")?;
    *state.0.lock().unwrap() = Some(child);

    // Clone the inner Arc out of State (State is not 'static / not Send across
    // the await), and move THIS into spawn_blocking. cancel() still uses
    // state.0 directly on the UI side.
    let state_inner = state.0.clone();

    // All blocking I/O (reading stdout, joining reader threads, child.wait())
    // runs here so the async fn returns control to the webview immediately.
    let join = tauri::async_runtime::spawn_blocking(move || -> Result<i32, String> {
        // Shared latest-progress + pending log batch. Reader threads only WRITE
        // these; the flush thread is the only emitter — that's the throttle.
        let latest: Arc<Mutex<Option<Progress>>> = Arc::new(Mutex::new(None));
        let logs: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
        let done = Arc::new(AtomicBool::new(false));

        // Flush thread: emit at most once per FLUSH_MS no matter the read rate.
        let flush = {
            let win = window.clone();
            let latest = latest.clone();
            let logs = logs.clone();
            let done = done.clone();
            std::thread::spawn(move || {
                let emit = |latest: &Mutex<Option<Progress>>, logs: &Mutex<Vec<String>>| {
                    if let Some(p) = latest.lock().unwrap().take() {
                        let _ = win.emit("progress", &p);
                    }
                    let batch: Vec<String> = std::mem::take(&mut *logs.lock().unwrap());
                    if !batch.is_empty() {
                        let _ = win.emit("log", batch.join("\n"));
                    }
                };
                loop {
                    std::thread::sleep(Duration::from_millis(FLUSH_MS));
                    emit(&latest, &logs);
                    if done.load(Ordering::Relaxed) {
                        emit(&latest, &logs); // final drain — last update never lost
                        break;
                    }
                }
            })
        };

        // stderr reader thread -> log batch (split on \r and \n).
        let err_handle = {
            let logs = logs.clone();
            std::thread::spawn(move || split_lines(stderr, |line| {
                logs.lock().unwrap().push(format!("[err] {line}"));
            }))
        };

        // stdout reader (on this blocking task's thread). Splits on BOTH \r and
        // \n because progress2 redraws with \r. NEVER emits — only stashes.
        split_lines(&mut stdout, |line| {
            if let Some(p) = parse_progress(line) {
                *latest.lock().unwrap() = Some(p);
            } else if !line.trim().is_empty() {
                logs.lock().unwrap().push(line.to_string());
            }
        });

        let _ = err_handle.join();
        let status = {
            let mut guard = state_inner.lock().unwrap();
            match guard.take() {
                Some(mut c) => c.wait().map_err(|e| format!("rsync wait failed: {e}"))?,
                None => { done.store(true, Ordering::Relaxed); let _ = flush.join(); return Ok(-1); } // cancelled
            }
        };
        done.store(true, Ordering::Relaxed);
        let _ = flush.join();

        let code = status.code().unwrap_or(-1);
        if code == 0 {
            let _ = window.emit("progress", Progress { percent: 100.0, ..Default::default() });
        }
        Ok(code)
    });

    // Await the blocking task. Outer Result is the join error; inner is ours.
    join.await.map_err(|e| format!("rsync task failed: {e}"))?
}

// Read bytes, calling `on_line` for each segment delimited by \r or \n.
// ponytail: hand-rolled split because BufReader::read_line blocks on \r-only
// progress redraws — the whole point of requirement #2.
fn split_lines<R: Read>(mut r: R, mut on_line: impl FnMut(&str)) {
    let mut buf = Vec::new();
    let mut byte = [0u8; 1];
    while let Ok(1) = r.read(&mut byte) {
        if byte[0] == b'\n' || byte[0] == b'\r' {
            if !buf.is_empty() {
                on_line(&String::from_utf8_lossy(&buf));
                buf.clear();
            }
        } else {
            buf.push(byte[0]);
        }
    }
    if !buf.is_empty() {
        on_line(&String::from_utf8_lossy(&buf));
    }
}

#[tauri::command]
fn cancel(state: State<'_, RunState>) -> Result<(), String> {
    if let Some(mut child) = state.0.lock().unwrap().take() {
        child.kill().map_err(|e| format!("Failed to kill rsync: {e}"))?;
    }
    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(RunState::default())
        .invoke_handler(tauri::generate_handler![run_rsync, cancel])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::parse_progress;

    #[test]
    fn progress_full_line() {
        let p = parse_progress("  1,234,567  42%  10.50MB/s  0:00:05 (xfr#5, to-chk=12/345)").unwrap();
        assert_eq!(p.percent, 42.0);
        assert_eq!(p.speed, "10.50MB/s");
        assert_eq!(p.eta, "0:00:05");
        assert_eq!(p.files, "333/345");
    }
    #[test]
    fn progress_minimal() {
        let p = parse_progress("100%").unwrap();
        assert_eq!(p.percent, 100.0);
        assert_eq!(p.speed, "");
        assert_eq!(p.files, "");
    }
    #[test]
    fn non_progress_lines() {
        assert!(parse_progress("sending incremental file list").is_none());
        assert!(parse_progress("").is_none());
    }
}
