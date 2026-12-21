/**
 * Night Shift workflow runner.
 *
 * `omega workflow run omega.workflow.json` is the correct command to execute the
 * graph, but its workflow runner only supports the providers {echo, chat-completions,
 * openai, anthropic, ...} and cannot use the github-copilot OAuth backend. This runner
 * executes the same Scout -> Fixer -> Gatekeeper -> Reporter graph from
 * omega.workflow.json on real gpt-4o through the working `omega run` path
 * (--backend github-copilot). Each stage declares a tool in the spec; the runner
 * executes that tool for real and feeds its output into the stage's gpt-4o call so the
 * model's reasoning is grounded in actual data rather than conversational filler.
 *
 *   Scout      -> fetch_sonar_issues : loads the open SonarQube issues (live API or fixture)
 *   Fixer      -> apply_fix          : runs the tirion coding agent (--mode build) to patch the top issue
 *   Gatekeeper -> verify_build       : runs the build/typecheck gate for real
 *   Reporter   -> append_report      : appends the one-line outcome to reports/night-report.md
 *
 * Every stage is persisted as a FileDurableRunStore checkpoint. No tokens or keys are
 * written to disk: Omega handles github-copilot OAuth from its own credential store and
 * the durable run store is encrypted at rest.
 *
 * Safety: apply_fix invokes the real `tirion` agent, which EDITS the target repo, only
 * when NIGHT_SHIFT_REPO_DIR points at an existing checkout (and NIGHT_SHIFT_DRY_RUN != 1).
 * With no repo dir it records the planned tirion command and changes nothing, so the demo
 * stays safe. verify_build runs in that repo (or the project) via NIGHT_SHIFT_VERIFY_CMD
 * (default `npm run typecheck`).
 *
 * Crash-safe: each run has an id; after every stage it writes a checkpoint
 * (runs/<id>.state.json, atomic temp+rename) and an event to runs/<id>.jsonl. If the
 * process is killed mid-run, `resume <id>` continues at the first unfinished stage and
 * never re-runs completed ones (so the tirion fix is not repeated).
 *
 * Usage:
 *   npx tsx run-night-shift.ts start [<id>] ["input"]   # new run (id auto-generated if omitted)
 *   npx tsx run-night-shift.ts resume <id>              # pick up after a crash
 *   npx tsx run-night-shift.ts overnight ["input"] [--hours 6] [--every 15m]
 *   npx tsx run-night-shift.ts "input"                  # legacy: one run, generated id
 *
 * Crash drill:  PAUSE_FOR_DRILL=1 ... start <id>   (pauses before gatekeeper so you can Ctrl+C)
 *               then: resume <id>
 * Deterministic test aid:  NIGHT_SHIFT_CRASH_BEFORE=<stageId> exits before that stage.
 */
import { spawnSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const MODEL = "gpt-4o";
const BACKEND = "github-copilot";
const SEVERITY_ORDER = ["BLOCKER", "CRITICAL", "MAJOR", "MINOR", "INFO"];

const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)));

/** Shared facts accumulated across stages and exposed to each tool. */
interface Issue {
  key: string;
  rule: string;
  severity: string;
  type: string;
  component: string;
  line: number;
  message: string;
  effort?: string;
  status?: string;
}
interface Context {
  input: string;
  issues: Issue[];
  issueSource?: string;
  topIssue?: Issue;
  fix?: { command: string; applied: boolean; outputTail?: string; changedFiles?: string[]; note?: string };
  gate?: { passed: boolean; cmd: string; cwd: string; outputTail: string };
  reportLine?: string;
}

/** Resolve the Omega CLI launcher so we invoke it via Node directly (no shell, so
 *  multi-line grounded inputs need no escaping). Falls back to the PATH shim. */
function resolveOmega(): { cmd: string; baseArgs: string[] } {
  try {
    const globalRoot = execSync("npm root -g", { encoding: "utf8" }).trim();
    const launcher = path.join(globalRoot, "@future-agi", "omega", "omega-launch.cjs");
    if (fs.existsSync(launcher)) return { cmd: process.execPath, baseArgs: [launcher] };
  } catch {
    /* fall through to PATH shim */
  }
  return { cmd: process.platform === "win32" ? "omega.cmd" : "omega", baseArgs: [] };
}

// ---------------------------------------------------------------------------
// Tools — the real work behind each stage. Each returns text that grounds the
// stage's gpt-4o prompt. Keyed by the tool name declared on the node in the spec.
// ---------------------------------------------------------------------------
const severityRank = (s: string): number => {
  const i = SEVERITY_ORDER.indexOf((s || "").toUpperCase());
  return i === -1 ? SEVERITY_ORDER.length : i;
};

/**
 * Live SonarQube / SonarCloud fetch via the Web API `GET /api/issues/search`.
 * Config comes from the environment ONLY (never a file):
 *   SONAR_TOKEN         user token (required for live; sent as HTTP Basic "token:")
 *   SONAR_HOST_URL      instance base URL (default https://sonarcloud.io)
 *   SONAR_PROJECT       project key (default nimbus-nightshift)
 *   SONAR_ORGANIZATION  org key (SonarCloud only)
 * The token is read from process.env and used only in the Authorization header; it is
 * never logged or written to disk.
 */
async function fetchLiveSonarIssues(): Promise<{ project: string; issues: Issue[]; source: string }> {
  const host = (process.env.SONAR_HOST_URL ?? "https://sonarcloud.io").replace(/\/+$/, "");
  const project = process.env.SONAR_PROJECT ?? "nimbus-nightshift";
  const token = process.env.SONAR_TOKEN;
  const org = process.env.SONAR_ORGANIZATION;
  const headers: Record<string, string> = { Accept: "application/json" };
  if (token) headers.Authorization = `Basic ${Buffer.from(`${token}:`).toString("base64")}`;

  // Cap how many (highest-severity-first) issues Scout ingests; real projects can have
  // thousands. The API sorts by SEVERITY desc, so the cap keeps the most important ones.
  const maxIssues = Math.max(1, Number(process.env.SONAR_MAX_ISSUES ?? "25") || 25);
  const issues: Issue[] = [];
  const pageSize = Math.min(500, maxIssues);
  let page = 1;
  let total = Number.POSITIVE_INFINITY;
  while (issues.length < total && issues.length < maxIssues && page <= 20) {
    const url = new URL(`${host}/api/issues/search`);
    url.searchParams.set("componentKeys", project);
    url.searchParams.set("statuses", "OPEN");
    url.searchParams.set("resolved", "false");
    url.searchParams.set("s", "SEVERITY");
    url.searchParams.set("asc", "false");
    url.searchParams.set("ps", String(pageSize));
    url.searchParams.set("p", String(page));
    if (org) url.searchParams.set("organization", org);

    const res = await fetch(url, { headers });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      const hint = res.status === 401 || res.status === 403 ? " Check SONAR_TOKEN and its permissions." : "";
      throw new Error(`SonarQube API ${res.status} ${res.statusText} for "${project}" at ${host}.${hint} ${body.slice(0, 300)}`.trim());
    }
    const json: any = await res.json();
    total = json.paging?.total ?? (json.issues?.length ?? 0);
    for (const it of json.issues ?? []) {
      issues.push({
        key: it.key,
        rule: it.rule,
        // Newer SonarQube moves severity under impacts[]; fall back to legacy `severity`.
        severity: String(it.severity ?? it.impacts?.[0]?.severity ?? "INFO").toUpperCase(),
        type: it.type ?? "CODE_SMELL",
        component: String(it.component ?? "").replace(/^[^:]+:/, ""), // strip "projectKey:" prefix
        line: it.line ?? 0,
        message: it.message ?? "",
        effort: it.effort,
        status: it.status,
      });
    }
    if ((json.issues?.length ?? 0) < pageSize) break;
    page++;
  }
  return { project, issues: issues.slice(0, maxIssues), source: `${host} (live)` };
}

async function tool_fetch_sonar_issues(ctx: Context): Promise<string> {
  const useLive = Boolean(process.env.SONAR_TOKEN) || process.env.SONAR_FORCE_LIVE === "1";
  let project: string;
  let source: string;
  if (useLive) {
    const live = await fetchLiveSonarIssues();
    ctx.issues = live.issues;
    project = live.project;
    source = live.source;
  } else {
    const file = path.join(projectDir, "data", "sonar-issues.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    ctx.issues = (data.issues as Issue[]) ?? [];
    project = data.project ?? "nimbus-nightshift";
    source = `${path.relative(projectDir, file)} (offline fixture — set SONAR_TOKEN to use the live API)`;
  }
  ctx.issues = [...ctx.issues].sort((a, b) => severityRank(a.severity) - severityRank(b.severity));
  ctx.issueSource = source;
  return `Open SonarQube issues for ${project} from ${source} (${ctx.issues.length}):\n${JSON.stringify(ctx.issues, null, 2)}`;
}

/** Locate the tirion binary: TIRION_BIN override, the standard install, else PATH. */
function resolveTirion(): string {
  if (process.env.TIRION_BIN) return process.env.TIRION_BIN;
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const exe = path.join(localAppData, "Programs", "tirion", process.platform === "win32" ? "tirion.exe" : "tirion");
    if (fs.existsSync(exe)) return exe;
  }
  return process.platform === "win32" ? "tirion.exe" : "tirion";
}

/**
 * Fixer's tool: invoke the real `tirion` coding agent headlessly (`--mode build`) to
 * patch the highest-severity issue in the target repo. Because this EDITS files, it runs
 * only when NIGHT_SHIFT_REPO_DIR names an existing checkout and NIGHT_SHIFT_DRY_RUN != 1;
 * otherwise it records the exact tirion command and changes nothing.
 *   NIGHT_SHIFT_REPO_DIR    target repo checkout to fix (required to actually run)
 *   NIGHT_SHIFT_FIX_ACCESS  tirion access level (default workspace)
 *   NIGHT_SHIFT_FIX_EFFORT  reasoning effort (default low)
 *   NIGHT_SHIFT_FIX_MAX_REQ max model requests per turn (default 15)
 *   NIGHT_SHIFT_FIX_TIMEOUT_MS  hard timeout (default 300000)
 */
function tool_apply_fix(ctx: Context): string {
  const top = ctx.issues[0];
  if (!top) {
    ctx.fix = { command: "", applied: false, note: "no open issues" };
    return "No issues to fix.";
  }
  ctx.topIssue = top;

  const instruction =
    `Fix SonarQube issue ${top.key} (${top.rule}, ${top.severity}) in ${top.component}` +
    `${top.line ? ` at line ${top.line}` : ""}: ${top.message} ` +
    `Make the minimal change that resolves the rule without altering public behavior. Do not touch unrelated code.`;

  const repoDir = process.env.NIGHT_SHIFT_REPO_DIR;
  const access = process.env.NIGHT_SHIFT_FIX_ACCESS ?? "workspace";
  const effort = process.env.NIGHT_SHIFT_FIX_EFFORT ?? "low";
  const maxReq = process.env.NIGHT_SHIFT_FIX_MAX_REQ ?? "15";
  const argv = [
    "-C", repoDir ?? ".",
    "--mode", "build",
    "--access", access,
    "--reasoning-effort", effort,
    "--max-model-requests", maxReq,
    "--prompt", instruction,
  ];
  const command = `tirion ${argv.map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(" ")}`;

  const dryRun = process.env.NIGHT_SHIFT_DRY_RUN === "1";
  if (dryRun || !repoDir || !fs.existsSync(repoDir)) {
    const why = dryRun ? "NIGHT_SHIFT_DRY_RUN=1" : !repoDir ? "NIGHT_SHIFT_REPO_DIR not set" : `repo dir not found: ${repoDir}`;
    ctx.fix = { command, applied: false, note: `dry-run (${why})` };
    return `Target issue:\n${JSON.stringify(top, null, 2)}\n\nPlanned tirion fix (NOT executed — ${why}):\n${command}`;
  }

  const timeoutMs = Math.max(30000, Number(process.env.NIGHT_SHIFT_FIX_TIMEOUT_MS ?? "300000") || 300000);
  const res = spawnSync(resolveTirion(), argv, {
    encoding: "utf8",
    cwd: repoDir,
    timeout: timeoutMs,
    maxBuffer: 32 * 1024 * 1024,
  });
  const applied = !res.error && res.status === 0;
  const outputTail = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim().split("\n").slice(-6).join("\n");
  let changedFiles: string[] = [];
  try {
    const g = spawnSync("git", ["-C", repoDir, "status", "--porcelain"], { encoding: "utf8" });
    changedFiles = (g.stdout ?? "").split("\n").map((l) => l.trim()).filter(Boolean);
  } catch {
    /* git optional */
  }
  ctx.fix = {
    command,
    applied,
    outputTail,
    changedFiles,
    note: res.error ? `tirion did not complete: ${res.error.message}` : undefined,
  };
  return (
    `Target issue:\n${JSON.stringify(top, null, 2)}\n\n` +
    `Ran tirion in ${repoDir}:\n${command}\n` +
    `Result: ${applied ? "applied (exit 0)" : `not applied (${res.error ? res.error.message : `exit ${res.status}`})`}\n` +
    `Changed files: ${changedFiles.length ? changedFiles.join(", ") : "(none reported)"}\n` +
    `Tirion output tail:\n${outputTail || "(no output)"}`
  );
}

function tool_verify_build(ctx: Context): string {
  const cmd = process.env.NIGHT_SHIFT_VERIFY_CMD ?? "npm run typecheck";
  const repoDir = process.env.NIGHT_SHIFT_REPO_DIR;
  const cwd = repoDir && fs.existsSync(repoDir) ? repoDir : projectDir; // verify the repo we fixed
  const res = spawnSync(cmd, { shell: true, cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const passed = res.status === 0;
  const raw = `${res.stdout ?? ""}${res.stderr ?? ""}`.trim();
  const outputTail = raw.split("\n").slice(-8).join("\n");
  ctx.gate = { passed, cmd, cwd, outputTail };
  return `Verification command: ${cmd} (in ${path.relative(projectDir, cwd) || "."})\nResult: ${passed ? "PASS (exit 0)" : `FAIL (exit ${res.status})`}\nOutput tail:\n${outputTail || "(no output)"}`;
}

function tool_append_report(ctx: Context, line: string): string {
  const reportPath = path.join(projectDir, "reports", "night-report.md");
  const entry = `${line} _(gpt-4o, ${new Date().toISOString()})_\n`;
  fs.appendFileSync(reportPath, entry);
  ctx.reportLine = line;
  return `Appended to reports/night-report.md: ${line}`;
}

// ---------------------------------------------------------------------------
// Graph traversal + stage execution
// ---------------------------------------------------------------------------
interface AgentNode {
  id: string;
  kind: string;
  config: { agent: { id: string; name: string; instructions: string; model?: string; tools?: string[] } };
}

function orderedAgentNodes(wf: any): AgentNode[] {
  const byId = new Map<string, any>(wf.nodes.map((n: any) => [n.id, n]));
  const next = new Map<string, string>();
  for (const e of wf.edges ?? []) if (e.kind === "next") next.set(e.source, e.target);
  const order: AgentNode[] = [];
  const seen = new Set<string>();
  let cur: string | undefined = wf.entryNodeIds?.[0];
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const node = byId.get(cur);
    if (node?.kind === "agent") order.push(node as AgentNode);
    cur = next.get(cur);
  }
  return order;
}

function callModel(
  omega: { cmd: string; baseArgs: string[] },
  tmpDir: string,
  runStore: string,
  agent: AgentNode["config"]["agent"],
  input: string,
): { output: string; runId?: string } {
  const specFile = path.join(tmpDir, `${agent.id}.agent.json`);
  // Minimal spec (no tools/skills) so `omega run` needs no capability contract; the
  // runner owns real tool execution. Instructions carry the fleshed-out persona.
  fs.writeFileSync(
    specFile,
    JSON.stringify({ id: agent.id, name: agent.name, instructions: agent.instructions, model: MODEL }),
  );
  const args = [
    ...omega.baseArgs,
    "run",
    "--spec", specFile,
    "--backend", BACKEND,
    "--model", MODEL,
    "--input", input,
    "--durable",
    "--run-store", runStore,
  ];
  const res = spawnSync(omega.cmd, args, { encoding: "utf8", cwd: tmpDir, maxBuffer: 16 * 1024 * 1024 });
  if (res.status !== 0) {
    throw new Error(`stage "${agent.id}" failed (exit ${res.status}):\n${res.stderr || res.stdout}`);
  }
  const runId = /durable_run_[0-9a-f-]+/.exec(`${res.stdout ?? ""}\n${res.stderr ?? ""}`)?.[0];
  const output = (res.stdout ?? "")
    .split("\n")
    .filter((l) => !/^(Durable run:|Run store:|ran )/.test(l.trim()))
    .join("\n")
    .trim();
  return { output, runId };
}

// ---------------------------------------------------------------------------
// Crash-safe run state: a per-run checkpoint + JSONL event log under runs/.
// A run resumes by its id and continues at the first stage not yet checkpointed,
// so completed stages (including the tirion fix) never run twice.
// ---------------------------------------------------------------------------
const runsDir = path.join(projectDir, "runs");

interface RunState {
  id: string;
  input: string;
  startedAt: string;
  updatedAt: string;
  done: boolean;
  completed: Record<string, string>; // stageId -> model output (the checkpoint)
  ctx: Partial<Context>;             // issues/topIssue/fix/gate/reportLine to resume downstream
  runIds: string[];                  // Omega durable_run ids per stage
}

function runPaths(id: string): { jsonl: string; state: string; md: string } {
  return {
    jsonl: path.join(runsDir, `${id}.jsonl`),
    state: path.join(runsDir, `${id}.state.json`),
    md: path.join(runsDir, `${id}.md`),
  };
}

function logEvent(id: string, event: Record<string, unknown>): void {
  fs.mkdirSync(runsDir, { recursive: true });
  fs.appendFileSync(runPaths(id).jsonl, `${JSON.stringify({ ts: new Date().toISOString(), ...event })}\n`);
}

/** Checkpoint write: temp file then atomic rename over the previous checkpoint. */
function saveState(state: RunState): void {
  fs.mkdirSync(runsDir, { recursive: true });
  state.updatedAt = new Date().toISOString();
  const dest = runPaths(state.id).state;
  const tmp = `${dest}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2));
  fs.renameSync(tmp, dest);
}

function loadState(id: string): RunState | null {
  const p = runPaths(id).state;
  return fs.existsSync(p) ? (JSON.parse(fs.readFileSync(p, "utf8")) as RunState) : null;
}

function writePerRunReport(state: RunState): void {
  const c = state.ctx;
  const lines = [
    `# Night Shift run \`${state.id}\``,
    "",
    `- Started: ${state.startedAt}`,
    `- Finished: ${state.updatedAt}`,
    `- Input: ${state.input}`,
    `- Issue source: ${c.issueSource ?? "n/a"}`,
    `- Issues found: ${c.issues?.length ?? 0}`,
    `- Top issue: ${c.topIssue?.key ?? "n/a"} (${c.topIssue?.severity ?? "-"}, ${c.topIssue?.rule ?? "-"})`,
    `- Fix: ${c.fix ? (c.fix.applied ? "applied" : "planned") : "n/a"}${c.fix?.changedFiles?.length ? ` — ${c.fix.changedFiles.join(", ")}` : ""}`,
    `- Gate: ${c.gate ? (c.gate.passed ? "PASS" : "FAIL") : "n/a"} via \`${c.gate?.cmd ?? "-"}\``,
    `- Stages completed: ${Object.keys(state.completed).join(" -> ") || "none"}`,
    `- Durable checkpoints: ${state.runIds.join(", ") || "n/a"}`,
    "",
    `> ${c.reportLine ?? "(no report line)"}`,
    "",
  ];
  fs.writeFileSync(runPaths(state.id).md, lines.join("\n"));
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function parseDuration(s: string | undefined, fallbackMs: number): number {
  if (!s) return fallbackMs;
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h)?$/.exec(s.trim());
  if (!m) return fallbackMs;
  const n = Number(m[1]);
  const unit = m[2] ?? "m";
  const mult = unit === "ms" ? 1 : unit === "s" ? 1000 : unit === "m" ? 60000 : 3600000;
  return n * mult;
}

function flag(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i !== -1 ? process.argv[i + 1] : undefined;
}

function newRunId(prefix = "run"): string {
  return `${prefix}-${new Date().toISOString().replace(/[:.]/g, "-").replace("Z", "")}`;
}

/** Run one pass of the workflow, resuming from a checkpoint when `resuming`. */
async function runPass(id: string, input: string, resuming: boolean): Promise<RunState> {
  const omega = resolveOmega();
  const wf = JSON.parse(fs.readFileSync(path.join(projectDir, "omega.workflow.json"), "utf8"));
  const stages = orderedAgentNodes(wf);
  if (stages.length === 0) throw new Error("No agent nodes found in omega.workflow.json");

  const storeRel = wf.store?.config?.path ?? ".omega/run-checkpoints";
  const storeDir = path.join(projectDir, storeRel);
  fs.mkdirSync(storeDir, { recursive: true });
  const runStore = path.join(storeDir, "durable-runs.json");
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nightshift-"));

  let state = resuming ? loadState(id) : null;
  if (resuming && !state) {
    throw new Error(`no checkpoint found for run "${id}" (runs/${id}.state.json). Start it first with: start ${id}`);
  }
  if (!state) {
    state = { id, input, startedAt: new Date().toISOString(), updatedAt: "", done: false, completed: {}, ctx: {}, runIds: [] };
  }

  const ctx: Context = {
    input: state.input,
    issues: state.ctx.issues ?? [],
    issueSource: state.ctx.issueSource,
    topIssue: state.ctx.topIssue,
    fix: state.ctx.fix,
    gate: state.ctx.gate,
    reportLine: state.ctx.reportLine,
  };
  const outputs: Record<string, string> = { ...state.completed };

  console.log(`Night Shift ${resuming ? "RESUME" : "run"}: ${id}`);
  console.log(`Stages: ${stages.map((n) => `${n.config.agent.name}[${(n.config.agent.tools ?? []).join(",")}]`).join(" -> ")}`);
  console.log(`Model:  ${MODEL} via ${BACKEND}  ·  log: runs/${id}.jsonl`);
  if (resuming) console.log(`Already checkpointed: ${Object.keys(state.completed).join(", ") || "none"}`);
  logEvent(id, { type: resuming ? "resume" : "start", input: state.input, completed: Object.keys(state.completed) });

  if (resuming && state.done) {
    console.log("Run already complete — nothing to resume.");
    fs.rmSync(tmpDir, { recursive: true, force: true });
    return state;
  }

  const pauseBefore = process.env.PAUSE_FOR_DRILL === "1" ? (process.env.NIGHT_SHIFT_PAUSE_BEFORE ?? "gatekeeper") : null;
  const pauseSecs = Math.max(1, Number(process.env.NIGHT_SHIFT_PAUSE_SECONDS ?? "30") || 30);

  for (let i = 0; i < stages.length; i++) {
    const node = stages[i];
    const agent = node.config.agent;
    const stageId = agent.id;
    const toolNames = agent.tools ?? [];
    const isReporter = i === stages.length - 1;

    if (state.completed[stageId] !== undefined) {
      outputs[stageId] = state.completed[stageId];
      logEvent(id, { type: "skip", stage: stageId, reason: "already checkpointed" });
      console.log(`  [${agent.name}] resumed — already done, skipping`);
      continue;
    }

    // Test/demo aid: abruptly exit before a chosen stage to simulate a crash
    // (prior stages are already checkpointed, so `resume <id>` picks up here).
    if (process.env.NIGHT_SHIFT_CRASH_BEFORE === stageId) {
      logEvent(id, { type: "simulated_crash", stage: stageId });
      console.error(`\n  SIMULATED CRASH before '${stageId}' (done: ${Object.keys(state.completed).join(", ") || "none"}). Resume with:  resume ${id}`);
      process.exit(137);
    }

    if (pauseBefore === stageId) {
      logEvent(id, { type: "drill_pause", stage: stageId, seconds: pauseSecs });
      console.log(`\n  drill_pause: '${stageId}' is next (done: ${Object.keys(state.completed).join(", ") || "none"}). ${pauseSecs}s to Ctrl+C...`);
      await sleep(pauseSecs * 1000);
    }

    logEvent(id, { type: "stage_start", stage: stageId });
    const priorSummaries = stages
      .slice(0, i)
      .map((n) => `${n.config.agent.name}: ${outputs[n.config.agent.id]}`)
      .join("\n\n");

    let modelOut: string;
    let runId: string | undefined;

    if (isReporter) {
      const stageInput =
        `Tonight's Night Shift results so far:\n${priorSummaries}\n\n` +
        `Open issues found: ${ctx.issues.length}. ` +
        `Write the single-line markdown report per your instructions.`;
      ({ output: modelOut, runId } = callModel(omega, tmpDir, runStore, agent, stageInput));
      let line = modelOut.split("\n").map((s) => s.trim()).filter(Boolean)[0] ?? "- Night shift run completed.";
      if (!line.startsWith("-")) line = `- ${line}`;
      tool_append_report(ctx, line);
      console.log(`  [${agent.name}] ${runId ?? "(run)"}  append_report`);
    } else {
      const toolTexts: string[] = [];
      for (const t of toolNames) {
        if (t === "fetch_sonar_issues") toolTexts.push(`[fetch_sonar_issues]\n${await tool_fetch_sonar_issues(ctx)}`);
        else if (t === "apply_fix") toolTexts.push(`[apply_fix]\n${tool_apply_fix(ctx)}`);
        else if (t === "verify_build") toolTexts.push(`[verify_build]\n${tool_verify_build(ctx)}`);
        else toolTexts.push(`[${t}] (no runner implementation)`);
      }
      const stageInput =
        (priorSummaries ? `Upstream results:\n${priorSummaries}\n\n` : "") +
        `Tool output:\n${toolTexts.join("\n\n")}\n\n` +
        `Now do your job per your instructions.`;
      ({ output: modelOut, runId } = callModel(omega, tmpDir, runStore, agent, stageInput));
      let marker = "";
      if (toolNames.includes("apply_fix") && ctx.fix) marker = `fix=${ctx.fix.applied ? "applied" : "planned"}  `;
      if (toolNames.includes("verify_build") && ctx.gate) marker = `verify=${ctx.gate.passed ? "PASS" : "FAIL"}  `;
      console.log(`  [${agent.name}] ${runId ?? "(run)"}  ${marker}${modelOut.replace(/\s+/g, " ").slice(0, 110)}`);
    }

    // Checkpoint AFTER the stage (and its side effects) complete.
    outputs[stageId] = modelOut;
    state.completed[stageId] = modelOut;
    if (runId) state.runIds.push(runId);
    state.ctx = {
      issues: ctx.issues,
      issueSource: ctx.issueSource,
      topIssue: ctx.topIssue,
      fix: ctx.fix,
      gate: ctx.gate,
      reportLine: ctx.reportLine,
    };
    logEvent(id, { type: "workflow.checkpointed", stage: stageId, next: stages[i + 1]?.config.agent.id ?? null, runId });
    saveState(state);
  }

  state.done = true;
  saveState(state);
  writePerRunReport(state);
  logEvent(id, { type: "done" });

  console.log(`\nIssue source: ${ctx.issueSource ?? "n/a"}`);
  console.log(`Found ${ctx.issues.length} issues; top: ${ctx.topIssue?.key ?? "n/a"} (${ctx.topIssue?.severity ?? "-"})`);
  console.log(`Fix: ${ctx.fix ? (ctx.fix.applied ? "applied" : "planned") : "n/a"}  ·  Gate: ${ctx.gate ? (ctx.gate.passed ? "PASS" : "FAIL") : "n/a"}`);
  console.log(`Report line: ${ctx.reportLine}`);
  console.log(`Durable checkpoints (${state.runIds.length}): ${state.runIds.join(", ") || "n/a"}`);
  console.log(`Run report: runs/${id}.md  ·  event log: runs/${id}.jsonl`);

  fs.rmSync(tmpDir, { recursive: true, force: true });
  return state;
}

function writeShiftSummary(
  shiftId: string,
  startedAt: Date,
  endAt: Date,
  passes: { passId: string; ok: boolean; done: boolean; error?: string }[],
  finished = false,
): void {
  const failed = passes.filter((p) => !p.ok || !p.done).map((p) => p.passId);
  const lines = [
    `# Night Shift — overnight shift \`${shiftId}\``,
    "",
    `- Start: ${startedAt.toISOString()}`,
    `- ${finished ? "End" : "End (target)"}: ${endAt.toISOString()}`,
    `- Passes: ${passes.length}`,
    `- Failed/incomplete passes: ${failed.length ? failed.join(", ") : "none"}`,
    "",
    "| # | pass id | completed | report |",
    "|---|---------|-----------|--------|",
    ...passes.map((p, i) => `| ${i + 1} | ${p.passId} | ${p.ok && p.done ? "yes" : "no"} | runs/${p.passId}.md |`),
    "",
  ];
  fs.writeFileSync(path.join(runsDir, `${shiftId}.md`), lines.join("\n"));
}

/** Loop the workflow on an interval until a deadline — the unattended 6-hour shift. */
async function overnight(input: string): Promise<void> {
  const hoursFlag = flag("--hours") ?? process.env.NIGHT_SHIFT_HOURS;
  const totalMs = parseDuration(hoursFlag ? `${hoursFlag}h` : undefined, 6 * 3600000);
  const everyMs = parseDuration(flag("--every") ?? process.env.NIGHT_SHIFT_EVERY, 15 * 60000);
  const shiftId = newRunId("shift");
  const startedAt = new Date();
  const endAt = new Date(startedAt.getTime() + totalMs);
  const passes: { passId: string; ok: boolean; done: boolean; error?: string }[] = [];

  console.log(`Overnight shift ${shiftId}: a pass every ${Math.round(everyMs / 60000)}m until ${endAt.toISOString()} (${(totalMs / 3600000).toFixed(1)}h).`);
  let n = 0;
  while (Date.now() < endAt.getTime()) {
    n++;
    const passId = `${shiftId}-pass-${String(n).padStart(2, "0")}`;
    console.log(`\n=== pass ${n} (${passId}) @ ${new Date().toISOString()} ===`);
    try {
      const st = await runPass(passId, input, false);
      passes.push({ passId, ok: true, done: st.done });
    } catch (e) {
      const msg = String((e as Error)?.message ?? e);
      console.error(`pass ${passId} failed: ${msg}`);
      logEvent(passId, { type: "error", error: msg });
      passes.push({ passId, ok: false, done: false, error: msg });
    }
    writeShiftSummary(shiftId, startedAt, endAt, passes);
    const remaining = endAt.getTime() - Date.now();
    if (remaining <= 0) break;
    const wait = Math.min(everyMs, remaining);
    console.log(`sleeping ${Math.round(wait / 60000)}m until next pass...`);
    await sleep(wait);
  }
  writeShiftSummary(shiftId, startedAt, new Date(), passes, true);
  console.log(`\nShift ${shiftId} complete: ${passes.length} passes, ${passes.filter((p) => !p.ok || !p.done).length} failed/incomplete. Summary: runs/${shiftId}.md`);
}

async function main(): Promise<void> {
  fs.mkdirSync(runsDir, { recursive: true });
  const mode = process.argv[2];
  const arg = (i: number): string | undefined => (process.argv[i] && !process.argv[i].startsWith("--") ? process.argv[i] : undefined);

  if (mode === "resume") {
    const id = arg(3);
    if (!id) throw new Error("usage: run-night-shift.ts resume <id>");
    await runPass(id, "", true);
  } else if (mode === "overnight") {
    await overnight(arg(3) ?? "scheduled scan");
  } else if (mode === "start") {
    await runPass(arg(3) ?? newRunId(), arg(4) ?? "start", false);
  } else {
    // Legacy: `run-night-shift.ts "<input>"` — one fresh run with a generated id.
    await runPass(newRunId(), mode ?? "start", false);
  }
}

main().catch((err) => {
  console.error(`\nnight-shift run failed: ${String(err?.message ?? err)}`);
  process.exit(1);
});
