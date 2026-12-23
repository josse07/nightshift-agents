# Night Shift — Submission, Demo & Video Playbook

Everything below is ready to go. Fill in the two bracketed links (submission form URL, final video URL) when you have them.

---

## 0. Your assets (links to paste into the submission)

| Deliverable | Link / path |
|---|---|
| **Agent-crew repo** (the project) | https://github.com/josse07/nightshift-agents → `night-shift/` |
| **Target repo** (what gets triaged) | https://github.com/josse07/nimbus-nightshift |
| **Passing SonarCloud `main`** | https://sonarcloud.io/summary/overall?id=josse07_nimbus-nightshift&branch=main |
| **6-hour run log** | `night-shift/runs/shift-2026-12-22T22-19-07-885.md` (+ 24 per-pass `.jsonl`/`.md`) |
| **Crash-recovery walkthrough** | `night-shift/DEMO.md` + `runs/demo1.jsonl` |
| **Morning report** | `night-shift/reports/night-report.md` |
| **Demo video** | `[PASTE YOUTUBE/LOOM LINK — unlisted is fine]` |

**Current status (verified today):** SonarCloud gate = **OK (green)**, **0 blockers**, vulnerabilities down 14 → 12. 6-hour unattended run completed (13 clean passes; 11 survived a real overnight network outage and self-recovered).

---

## 1. Submission procedure

1. **Rotate the exposed key first (2 min, do this before going public to judges).**
   The old Firebase API key + OAuth client ID are still in git history. In the [Firebase console](https://console.firebase.google.com/) → Project settings → General, regenerate the Web API key; under Google Cloud → Credentials, rotate/restrict the OAuth client ID. (The app reads them from `VITE_FIREBASE_API_KEY` / `VITE_FIREBASE_OAUTH_CLIENT_ID` now, so set the new values in your deploy env.)
2. **Confirm both repos are public** (Settings → General → Danger Zone → Change visibility). Judges must be able to open them.
3. **Open the hackathon submission form** `[PASTE OFFICIAL SUBMISSION URL — from the WeMakeDevs Night Shift page / Discord]` and fill in:
   - Project name: **Night Shift**
   - One-liner: *Four Omega agents (Scout → Fixer → Gatekeeper → Reporter, gpt-4o) that triage live SonarQube issues overnight and pick up exactly where they left off after a crash.*
   - Repo link (row 1 above), SonarCloud link (row 3), video link, and the 6-hour-log + DEMO.md paths.
4. **Call out the two optional tracks** in the description:
   - *Crash recovery:* see `DEMO.md` — resume skips completed stages, proven by `runs/demo1.jsonl`.
   - *Best morning report:* `reports/night-report.md` — one dated line per completed pass.
5. **Submit before 11:59 pm IST, Wed 23 Dec 2026.** Give yourself a 1-hour buffer — don't push it to the last minute.

---

## 2. Video procedure (≤ 3 minutes)

**Record with:** Windows **Xbox Game Bar** (`Win + G` → capture) or **OBS Studio** (free). Record the terminal + browser at 1080p. Keep it under 3:00 — judges stop watching at the limit.

**Setup before you hit record** (so there's no dead air):
- Terminal open at `C:\Users\Ayoola\nightshift-agents\night-shift`, font bumped up (readable on playback).
- Browser tab 1: the green SonarCloud link. Browser tab 2: the repo.
- Run the demo once off-camera first so the gpt-4o/network path is warm.

**Script / shot list:**

| Time | Show | Say (roughly) |
|---|---|---|
| 0:00–0:20 | Title slide or repo README | "Night Shift is four agents on Omega that run a SonarQube cleanup shift overnight — and survive crashes." |
| 0:20–0:50 | `omega.workflow.json` + `run-night-shift.ts` briefly | "Scout pulls *live* Sonar issues, Fixer calls the Tirion coding agent, Gatekeeper runs the build, Reporter writes the morning report. All gpt-4o." |
| 0:50–1:10 | SonarCloud green gate tab | "Against a real project — gate is green, zero blockers. The agents actually removed the hard-coded secrets." |
| **1:10–2:20** | **Live crash demo (Section 3 below)** | **"Here's the graded part."** Start → Ctrl+C mid-shift → `resume` → show Scout/Fixer skipped → `cat runs/demo1.jsonl` showing one `stage_start` each. This is the centerpiece — give it the most time. |
| 2:20–2:45 | `runs/shift-….md` + `reports/night-report.md` | "Left unattended for 6 hours it ran 24 passes, survived a real network outage mid-run, and kept a clean morning report." |
| 2:45–3:00 | Repo link on screen | "Public repo and the full run logs are linked below. Thanks." |

**Tip:** if the live crash demo makes you nervous on camera, the deterministic version (`NIGHT_SHIFT_CRASH_BEFORE=gatekeeper`) produces the identical result with no timing pressure — see the note in Section 3.

---

## 3. Live crash-recovery demo (the commands to run on camera)

Run from `C:\Users\Ayoola\nightshift-agents\night-shift`. **Read-only against the live project — nothing is edited or pushed.**

**Option A — real Ctrl+C (most convincing):**
```powershell
cd C:\Users\Ayoola\nightshift-agents\night-shift
$env:SONAR_FORCE_LIVE="1"; $env:SONAR_PROJECT="josse07_nimbus-nightshift"; $env:PAUSE_FOR_DRILL="1"
npx tsx run-night-shift.ts start demo-live "nightly nimbus triage"
#  → wait for "drill_pause: 'gatekeeper' is next … 30s to Ctrl+C", then press Ctrl+C
npx tsx run-night-shift.ts resume demo-live
Get-Content runs\demo-live.jsonl
```

**Option B — deterministic (no timing pressure, identical outcome):**
```powershell
cd C:\Users\Ayoola\nightshift-agents\night-shift
$env:SONAR_FORCE_LIVE="1"; $env:SONAR_PROJECT="josse07_nimbus-nightshift"; $env:NIGHT_SHIFT_CRASH_BEFORE="gatekeeper"
npx tsx run-night-shift.ts start demo-live "nightly nimbus triage"
Remove-Item Env:NIGHT_SHIFT_CRASH_BEFORE
npx tsx run-night-shift.ts resume demo-live
Get-Content runs\demo-live.jsonl
```

**What to point at on screen:**
1. First run: Scout ✅ and Fixer ✅ complete, then the process dies before Gatekeeper.
2. `resume`: **"[Scout] resumed — already done, skipping"** and the same for Fixer — only Gatekeeper + Reporter run.
3. `demo-live.jsonl`: `scout` and `fixer` each appear with **exactly one** `stage_start`, then `skip` after `resume`. That one line is the whole proof — completed work never repeats.

> Use a fresh run id (`demo-live`) so you don't overwrite the committed `demo1` evidence.

---

## Quick pre-submit checklist

- [ ] Rotated the Firebase key + OAuth client ID
- [ ] Both repos public
- [ ] SonarCloud link shows green / 0 blockers
- [ ] Video recorded, < 3:00, uploaded (unlisted OK), link ready
- [ ] Submission form filled with all links
- [ ] Submitted with a buffer before 11:59 pm IST
