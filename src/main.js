const { invoke } = window.__TAURI__.core;
const { open } = window.__TAURI__.dialog;
const { listen } = window.__TAURI__.event;

// flag -> [short description, full man tooltip]
const OPTIONS = {
  Basic: {
    "-a": ["archive", "archive mode; equals -rlptgoD (recursive, links, perms, times, group, owner, devices)"],
    "-r": ["recursive", "recurse into directories"],
    "-v": ["verbose", "increase verbosity"],
    "-z": ["compress", "compress file data during the transfer"],
    "-h": ["human-readable", "output numbers in a human-readable format"],
    "-P": ["progress + partial", "same as --partial --progress; keeps partial files and shows progress"],
    "--partial": ["keep partial", "keep partially transferred files"],
    "-u": ["update", "skip files that are newer on the receiver"],
    "--mkpath": ["make dest path", "create destination's missing path components"],
  },
  "Delete & Sync": {
    "--delete": ["delete extraneous", "delete extraneous files from destination dirs"],
    "--delete-before": ["delete before", "receiver deletes before transfer, not during"],
    "--delete-after": ["delete after", "receiver deletes after transfer, not during"],
    "--delete-excluded": ["delete excluded", "also delete excluded files from destination dirs"],
    "--existing": ["only existing", "skip creating new files on receiver"],
    "--ignore-existing": ["skip existing", "skip updating files that already exist on receiver"],
    "--remove-source-files": ["move (rm source)", "sender removes synchronized files (non-dir)"],
  },
  Safety: {
    "-n": ["dry-run", "perform a trial run with no changes made"],
    "--backup": ["backup", "make backups (see --suffix & --backup-dir)"],
    "--checksum": ["checksum", "skip based on checksum, not mod-time & size"],
    "--size-only": ["size only", "skip files that match in size"],
    "-x": ["one filesystem", "don't cross filesystem boundaries"],
  },
  "Permissions & Time": {
    "-p": ["perms", "preserve permissions"],
    "-t": ["times", "preserve modification times"],
    "-o": ["owner", "preserve owner (super-user only)"],
    "-g": ["group", "preserve group"],
    "-l": ["links", "copy symlinks as symlinks"],
    "-H": ["hard links", "preserve hard links"],
    "-A": ["ACLs", "preserve ACLs (implies --perms)"],
    "-X": ["xattrs", "preserve extended attributes"],
    "--numeric-ids": ["numeric ids", "don't map uid/gid values by user/group name"],
  },
  Output: {
    "--stats": ["stats", "give some file-transfer stats"],
    "-i": ["itemize", "output a change-summary for all updates"],
  },
};

// Build the checkbox grid.
const groupsEl = document.getElementById("option-groups");
// Sensible defaults checked on load.
const DEFAULTS = new Set(["-a", "-r", "-v", "-z"]);

for (const [group, flags] of Object.entries(OPTIONS)) {
  const div = document.createElement("div");
  div.className = "group";
  div.innerHTML = `<h3>${group}</h3>`;
  for (const [flag, [short, full]] of Object.entries(flags)) {
    const id = "opt" + flag.replace(/-/g, "_");
    const label = document.createElement("label");
    label.className = "opt";
    label.title = `${flag}: ${full}`;
    label.innerHTML = `<input type="checkbox" data-flag="${flag}" id="${id}" ${DEFAULTS.has(flag) ? "checked" : ""} />
      <span><code>${flag}</code> ${short}</span>`;
    div.appendChild(label);
  }
  groupsEl.appendChild(div);
}

const $ = (id) => document.getElementById(id);

// Simple-mode presets: preset value -> base flags.
const PRESETS = {
  copy: ["-a"],
  mirror: ["-a", "--delete"],
  update: ["-a", "-u"],
};

const activeMode = () => document.querySelector("[name=mode]:checked").value;

// Build args from the SIMPLE mode: one preset + plain-language toggles.
function buildSimpleArgs() {
  const preset = document.querySelector("[name=preset]:checked").value;
  const args = [...PRESETS[preset]];
  if ($("s-compress").checked) args.push("-z");
  if ($("s-dryrun").checked) args.push("-n");
  if ($("s-verbose").checked) args.push("-v");
  return args;
}

// Build args from the ADVANCED mode: the full checkbox grid.
function buildAdvancedArgs() {
  const args = [];
  for (const cb of document.querySelectorAll("[data-flag]:checked")) {
    args.push(cb.dataset.flag);
  }
  if ($("opt-exclude").checked && $("exclude-val").value.trim()) {
    args.push("--exclude=" + $("exclude-val").value.trim());
  }
  if ($("opt-bwlimit").checked && $("bwlimit-val").value.trim()) {
    args.push("--bwlimit=" + $("bwlimit-val").value.trim());
  }
  return args;
}

// Collect args from whichever mode is active (never mixed).
function buildArgs() {
  return activeMode() === "simple" ? buildSimpleArgs() : buildAdvancedArgs();
}

function updatePreview() {
  const args = buildArgs();
  const parts = ["rsync", "--info=progress2", ...args, $("src").value || "<src>", $("dst").value || "<dst>"];
  $("cmd-preview").value = parts.map((p) => (/\s/.test(p) ? `"${p}"` : p)).join(" ");
}

document.addEventListener("input", updatePreview);
document.addEventListener("change", updatePreview);

// Mode toggle: show one block, hide the other. Preview updates via the global
// change listener above (built from whichever mode is now active).
function applyMode() {
  const simple = activeMode() === "simple";
  $("simple-mode").classList.toggle("hidden", !simple);
  $("advanced-mode").classList.toggle("hidden", simple);
}
for (const r of document.querySelectorAll("[name=mode]")) r.addEventListener("change", applyMode);
applyMode();
updatePreview();

// Browse buttons -> native folder picker.
for (const btn of document.querySelectorAll("[data-browse]")) {
  btn.addEventListener("click", async () => {
    const dir = await open({ directory: true, multiple: false });
    if (dir) {
      $(btn.dataset.browse).value = dir;
      updatePreview();
    }
  });
}

// Theme toggle — persisted in localStorage, default dark.
function applyTheme(theme) {
  document.documentElement.dataset.theme = theme;
  $("theme-toggle").textContent = theme === "light" ? "☀️" : "🌙";
}
applyTheme(localStorage.getItem("theme") || "dark");
$("theme-toggle").addEventListener("click", () => {
  const next = document.documentElement.dataset.theme === "light" ? "dark" : "light";
  localStorage.setItem("theme", next);
  applyTheme(next);
});

// Log panel toggle.
$("log-toggle").addEventListener("click", () => {
  const log = $("log");
  log.classList.toggle("hidden");
  const open = !log.classList.contains("hidden");
  if (open) { log.textContent = logLines.join("\n"); log.scrollTop = log.scrollHeight; }
  $("log-toggle").textContent = (open ? "▼" : "▶") + " Output log";
});

// Bounded ring buffer — never let the DOM grow unbounded (requirement #3).
const LOG_MAX = 500;
let logLines = [];
function appendLog(batch) {
  // Backend sends a \n-joined batch, not single lines.
  for (const line of batch.split("\n")) logLines.push(line);
  if (logLines.length > LOG_MAX) logLines = logLines.slice(-LOG_MAX);
  const log = $("log");
  if (log.classList.contains("hidden")) return; // off by default — skip DOM work
  log.textContent = logLines.join("\n");
  log.scrollTop = log.scrollHeight;
}

function setProgress(p, instant) {
  // p is either a number (reset) or {percent, speed, eta, files} from backend.
  const pct = typeof p === "number" ? p : p.percent;
  const fill = $("bar-fill");
  // Reset to 0 with no easing so the bar doesn't animate down from the last run.
  fill.style.transition = instant ? "none" : "";
  fill.style.width = pct + "%";
  if (instant) void fill.offsetWidth; // force reflow before transitions resume
  $("pct").textContent = Math.round(pct) + "%";
  if (typeof p === "object") {
    $("stat-speed").textContent = p.speed || "—";
    $("stat-eta").textContent = p.eta || "—";
    $("stat-files").textContent = p.files || "—";
  }
}

function setStatus(msg, cls) {
  const s = $("status");
  s.textContent = msg;
  s.className = "status" + (cls ? " " + cls : "");
}

// Live event listeners (registered once). Both events are already throttled
// by the backend — the frontend just renders the latest.
listen("progress", (e) => setProgress(e.payload));
listen("log", (e) => appendLog(e.payload));

// Stay clickable during a transfer (they don't change the command).
const KEEP_LIVE = new Set(["cancel", "log-toggle", "theme-toggle"]);

function setRunning(running) {
  // Lock all inputs/checkboxes/browse buttons during a transfer; Cancel etc. stay live.
  for (const el of document.querySelectorAll("input, button")) {
    if (!KEEP_LIVE.has(el.id)) el.disabled = running;
  }
  $("cancel").disabled = !running;
}

$("cancel").addEventListener("click", () => invoke("cancel"));

$("start").addEventListener("click", async () => {
  const src = $("src").value.trim();
  const dst = $("dst").value.trim();
  if (!src || !dst) {
    setStatus("Source and destination are required.", "err");
    return;
  }

  setRunning(true);
  logLines = [];
  $("log").textContent = "";
  setProgress(0, true);
  setStatus("Running…");

  try {
    const code = await invoke("run_rsync", { args: buildArgs(), src, dst });
    if (code === 0) {
      setProgress(100);
      setStatus("Transfer complete.", "ok");
    } else if (code === -1) {
      setStatus("Transfer cancelled.", "err");
    } else {
      setStatus(`rsync exited with code ${code}. See log for details.`, "err");
    }
  } catch (err) {
    setStatus(String(err), "err");
  } finally {
    setRunning(false);
  }
});
