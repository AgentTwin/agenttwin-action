#!/usr/bin/env node
// Turns a container run's --json result into a GitHub step summary and a fail/pass decision. Node is already on
// GitHub's ubuntu runners; this script never installs anything and never needs an npm token.
import { appendFileSync, readFileSync } from 'node:fs';

/** Only a result that says passed or fixed, from a process that exited 0, counts as tested. No readable result is couldnt-run, whatever the exit code. */
export function outcome(result, failOn = 'findings', exitCode) {
  const findings = Array.isArray(result?.findings) ? result.findings : [];
  const claimsPass = result?.status === 'passed' || result?.status === 'fixed';
  const state = findings.length ? 'findings' : !result ? 'couldnt-run'
    : claimsPass ? (exitCode === 0 ? 'tested' : 'partly-tested') : 'partly-tested';
  return { state, findings, fail: failOn === 'never' ? false : state !== 'tested' };
}

export function summary(result, code, failOn) {
  const { state, findings } = outcome(result, failOn, code);
  const lines = [`## AgentTwin: ${state}`, ''];
  if (result?.workflow?.title) lines.push(`Workflow: ${result.workflow.title}`, '');
  if (findings.length) {
    for (const f of findings.slice(0, 20)) lines.push(`- **${f.severity ?? 'medium'}** ${f.title}${f.detail ? ` — ${f.detail}` : ''}`);
    if (findings.length > 20) lines.push(`- …and ${findings.length - 20} more in result.json`);
  } else if (state === 'couldnt-run') {
    lines.push('AgentTwin stopped before writing a result, so nothing was tested; see the job log.');
  } else if (state === 'partly-tested' && (result?.status === 'passed' || result?.status === 'fixed')) {
    lines.push(`The run reported ${result.status} but exited with code ${Number.isFinite(code) ? code : 'unknown'}, so it is not a pass; see the job log and result.json.`);
  } else if (state === 'partly-tested') {
    lines.push('The run did not finish a clean pass; see the job log and result.json.');
  } else {
    lines.push('No findings under the standard faults.');
  }
  lines.push('', `Exit code: ${Number.isFinite(code) ? code : 'unknown'}`);
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [, , resultPath, codeText, failOn = 'findings'] = process.argv;
  let result;
  try { result = JSON.parse(readFileSync(resultPath, 'utf8')); } catch { result = undefined; }
  const code = Number(codeText);
  const { state, fail } = outcome(result, failOn, code);
  const text = summary(result, code, failOn);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `state=${state}\nfail=${fail}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
  console.log(text);
}
