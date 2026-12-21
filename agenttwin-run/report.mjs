#!/usr/bin/env node
// Turns a container run's --json result into a GitHub step summary and a fail/pass decision. Node is already on
// GitHub's ubuntu runners; this script never installs anything and never needs an npm token.
import { appendFileSync, readFileSync } from 'node:fs';

const [, , resultPath, codeText, failOn = 'findings'] = process.argv;
const code = Number(codeText);
const summary = process.env.GITHUB_STEP_SUMMARY;
let result;
try { result = JSON.parse(readFileSync(resultPath, 'utf8')); } catch { result = undefined; }

const findings = Array.isArray(result?.findings) ? result.findings : [];
const incomplete = result?.status === 'incomplete' || (!result && code === 2);
const state = findings.length ? 'findings' : !result ? 'couldnt-run' : incomplete ? 'partly-tested' : 'tested';
const out = process.env.GITHUB_OUTPUT;
const fail = failOn === 'never' ? false
  : failOn === 'incomplete' ? (findings.length > 0 || incomplete)
  : (findings.length > 0 || (code !== 0 && code !== 1) || incomplete);
if (out) appendFileSync(out, `state=${state}\nfail=${fail}\n`);

const lines = [`## AgentTwin: ${state}`, ''];
if (result?.workflow?.title) lines.push(`Workflow: ${result.workflow.title}`, '');
if (findings.length) {
  for (const f of findings.slice(0, 20)) lines.push(`- **${f.severity ?? 'medium'}** ${f.title}${f.detail ? ` — ${f.detail}` : ''}`);
  if (findings.length > 20) lines.push(`- …and ${findings.length - 20} more in result.json`);
} else if (incomplete) {
  lines.push('The run did not finish a clean pass; see the job log and result.json.');
} else {
  lines.push('No findings under the standard faults.');
}
lines.push('', `Exit code: ${Number.isFinite(code) ? code : 'unknown'}`);
if (summary) appendFileSync(summary, `${lines.join('\n')}\n`);
console.log(lines.join('\n'));
