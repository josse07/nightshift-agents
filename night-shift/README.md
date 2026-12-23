# Night Shift

An autonomous overnight code-remediation crew for the **nimbus-nightshift** repo, built for the
WeMakeDevs **Night Shift** hackathon (Sonar + Future AGI). Four agents run on **Omega**, the Fixer
uses the **Tirion** coding agent, and the whole shift is **crash-safe**: if the process is killed
mid-run it picks up at the next unfinished step instead of starting over.

```
Scout  ──▶  Fixer  ──▶  Gatekeeper  ──▶  Reporter
fetch      apply_fix     verify_build     append_report
SonarQube  (tirion)      (build/tests)    (night-report.md)
```

| Agent | Job | Tool (runs for real) |
|-------|-----|----------------------|
| **Scout** | Pull open SonarQube issues and triage by severity | `fetch_sonar_issues` — live SonarQube/SonarCloud API (or an offline fixture) |
| **Fixer** | Patch the top issue | `apply_fix` — runs **tirion** `--mode build` against the target repo |
| **Gatekeeper** | Verify the build; never pass a failing one | `verify_build` — runs `npm run typecheck` (configurable) |
| **Reporter** | Write the one-line outcome | `append_report` — appends to `reports/night-report.md` |

Each stage is a real Omega agent run on **gpt-4o** (via the github-copilot backend) and is persisted
as a durable checkpoint.

## Prerequisites

- Node.js 22+ and Git.
- The **Omega** CLI (`@future-agi/omega`) on your `PATH`, signed in to a model backend
  (`omega auth status`). This project uses **gpt-4o via github-copilot**.
- The **Tirion** coding agent installed and signed in (`tirion doctor`), only needed when the Fixer
  should actually edit a repo.
- `npm install` in this folder.

## Configuration (environment only — never commit secrets)

Copy `.env.example` and set what you need in your shell. The SonarQube token and all credentials stay
in the environment; nothing is written to a file by this project.

```powershell
$env:SONAR_TOKEN="<your-sonar-token>"          # omit -> Scout uses the offline fixture
$env:SONAR_HOST_URL="https://sonarcloud.io"
$env:SONAR_PROJECT="<your-project-key>"
$env:SONAR_ORGANIZATION="<org>"                # SonarCloud only
$env:NIGHT_SHIFT_REPO_DIR="C:/path/to/repo"    # omit -> Fixer plans the tirion command, edits nothing
```

Other knobs (all optional) are documented in [`.env.example`](.env.example): `SONAR_MAX_ISSUES`,
`NIGHT_SHIFT_VERIFY_CMD`, `NIGHT_SHIFT_FIX_ACCESS/EFFORT/MAX_REQ`, `NIGHT_SHIFT_HOURS/EVERY`, and the
crash-drill controls below.

## Validate

```powershell
omega workflow validate omega.workflow.json --json
npm run typecheck
```

## Run

**One pass** (new run with an id you choose):
```powershell
npx tsx run-night-shift.ts start tonight "scan nimbus"
```

**Resume after a crash** (continues at the first unfinished stage):
```powershell
npx tsx run-night-shift.ts resume tonight
```

**Unattended 6-hour shift** (a pass every 15 minutes, each with its own run id):
```powershell
npx tsx run-night-shift.ts overnight "scheduled scan" --hours 6 --every 15m
```

Keep the machine awake for the full shift:
```powershell
powercfg /change standby-timeout-ac 0; powercfg /change monitor-timeout-ac 0
```

## Crash recovery — "pick up after a crash"

After every stage the runner writes a checkpoint (`runs/<id>.state.json`, via an atomic
temp-file + rename) and appends an event to `runs/<id>.jsonl`. On `resume <id>` it skips any stage
already recorded as complete, so **the tirion fix never runs twice**.

Demo it live:
```powershell
$env:PAUSE_FOR_DRILL="1"; npx tsx run-night-shift.ts start drill "scan nimbus"
#   ... completes Scout + Fixer, then pauses before Gatekeeper — press Ctrl+C ...
npx tsx run-night-shift.ts resume drill
```

Proof is in the event log — completed stages appear once, never repeated on resume:
```powershell
Get-Content runs/drill.jsonl
# start / stage_start scout / workflow.checkpointed scout / stage_start fixer /
# workflow.checkpointed fixer / (crash) / resume / skip scout / skip fixer /
# stage_start gatekeeper / ... / done
```

For a deterministic test (no manual timing), set `NIGHT_SHIFT_CRASH_BEFORE=gatekeeper` to exit before
that stage.

A full worked walkthrough of a real crash → resume run (against the live SonarCloud project), with the
event-log proof, is in [`DEMO.md`](DEMO.md).

## What gets written

| Path | What |
|------|------|
| `reports/night-report.md` | The **morning report** — one bullet per completed run |
| `runs/<id>.jsonl` | Event log for a run (the crash-recovery evidence) |
| `runs/<id>.md` | Per-run report (issues, top fix, gate, checkpoints) |
| `runs/<id>.state.json` | Resumable checkpoint (gitignored — keep local) |
| `runs/shift-<ts>.md` | Overnight shift summary: start, end, per-pass results |
| `.omega/run-checkpoints/durable-runs.json` | Omega's durable run store (encrypted, gitignored) |

## Security

No tokens or keys are written to disk. Omega handles github-copilot OAuth from its own credential
store, the SonarQube token is read from the environment and used only in the request header, and the
durable run store is encrypted at rest. Commit the `runs/*.jsonl` logs and `*.md` reports; the
`*.state.json` checkpoints are gitignored.

## Layout

```
omega.workflow.json   the Scout→Fixer→Gatekeeper→Reporter graph (instructions + tools per node)
run-night-shift.ts    the crash-safe runner (start / resume / overnight)
data/sonar-issues.json  offline SonarQube fixture (used when SONAR_TOKEN is unset)
reports/night-report.md morning report
runs/                   per-run logs, reports, checkpoints, shift summaries
```
