# Night Shift — Crash-Recovery Demo

**The graded behavior: a run that is killed mid-shift picks up exactly where it stopped, without repeating completed work.**

Four agents run on Omega (gpt-4o via github-copilot): **Scout** pulls live SonarQube issues → **Fixer** plans/applies a fix → **Gatekeeper** verifies the build → **Reporter** writes the morning report. After every stage the runner writes an atomic checkpoint (`runs/<id>.state.json`) and an event to `runs/<id>.jsonl`. `resume <id>` continues at the first unfinished stage.

Run against the live project `josse07_nimbus-nightshift` in read-only mode (nothing edited or pushed).

---

## Beat 1 — start a run, then crash it

```
$ npx tsx run-night-shift.ts start demo1 "nightly nimbus triage"
Night Shift run: demo1
Stages: Scout[fetch_sonar_issues] -> Fixer[apply_fix] -> Gatekeeper[verify_build] -> Reporter[append_report]
Model:  gpt-4o via github-copilot  ·  log: runs/demo1.jsonl
  [Scout]  durable_run_ecfb5513…  Triage: AaKErCC-B4L_hUY2PURt (BLOCKER, json:S6418) — "apiKey" hard-coded …
  [Fixer]  durable_run_9b759464…  fix=planned  RULE: json:S6418  WHERE: firebase-applet-config.json:10 …

  SIMULATED CRASH before 'gatekeeper' (done: scout, fixer). Resume with:  resume demo1
```

Scout and Fixer completed and were **checkpointed**; the process died before Gatekeeper.
(In a live demo this is a real `Ctrl+C` during the `PAUSE_FOR_DRILL` pause; here it is a deterministic crash injection — same result.)

## Beat 2 — resume: it picks up where it died

```
$ npx tsx run-night-shift.ts resume demo1
Night Shift RESUME: demo1
Already checkpointed: scout, fixer
  [Scout]  resumed — already done, skipping
  [Fixer]  resumed — already done, skipping
  [Gatekeeper]  durable_run_6395232e…  verify=PASS  GATE: PASS (npm run typecheck, exit 0)
  [Reporter]    durable_run_b86d8927…  append_report

Found 25 issues; top: AaKErCC-B4L_hUY2PURu (BLOCKER)  ·  Gate: PASS
```

Scout and Fixer are **skipped** — no repeated Sonar fetch, no repeated fix. Only Gatekeeper and Reporter run.

## Beat 3 — the proof (the event log)

```
$ cat runs/demo1.jsonl
start
stage_start            scout
workflow.checkpointed  scout
stage_start            fixer
workflow.checkpointed  fixer
simulated_crash        gatekeeper
resume
skip                   scout
skip                   fixer
stage_start            gatekeeper
workflow.checkpointed  gatekeeper
stage_start            reporter
workflow.checkpointed  reporter
done
```

`scout` and `fixer` each have exactly **one** `stage_start`. After `resume` they are `skip`ped. A plain second run would have shown `stage_start scout` again — the log proves it didn't.

---

## How to reproduce / record (real Ctrl+C version)

```powershell
cd C:\Users\Ayoola\nightshift-agents\night-shift
$env:SONAR_FORCE_LIVE="1"; $env:SONAR_PROJECT="josse07_nimbus-nightshift"; $env:PAUSE_FOR_DRILL="1"
npx tsx run-night-shift.ts start demo1 "nightly nimbus triage"
#   wait for "drill_pause: 'gatekeeper' is next … 30s to Ctrl+C" → press Ctrl+C
npx tsx run-night-shift.ts resume demo1
Get-Content runs\demo1.jsonl
```

Full raw transcript: [`runs/demo1-crash-recovery-transcript.txt`](runs/demo1-crash-recovery-transcript.txt)
