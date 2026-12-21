import { runAgent } from "@future-agi/omega-core";
import fs from "fs";

export async function scout(task) {
  console.log("Scout: Fetching issues...");
  return { issues: [{ id: "issue-1", title: "Test issue" }] };
}

export async function fixer(issue) {
  console.log(`Fixer: Fixing ${issue.id}...`);
  // Stubbed fix
  return { success: true };
}

export async function gatekeeper(result) {
  console.log("Gatekeeper: Running tests...");
  return { testsPassed: true };
}

export async function reporter(result) {
  console.log("Reporter: Reporting success.");
  fs.appendFileSync("reports/night-report.md", `- Fixed issue: ${result.id}\n`);
  return { reported: true };
}
