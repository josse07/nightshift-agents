import { scout, fixer, gatekeeper, reporter } from "./agents";

export async function runWorkflow(input) {
  const issues = await scout(input);
  for (const issue of issues.issues) {
    const fixResult = await fixer(issue);
    if (fixResult.success) {
      const gateResult = await gatekeeper(fixResult);
      if (gateResult.testsPassed) {
        await reporter(issue);
      }
    }
  }
}
