#!/usr/bin/env node
/**
 * Turns the main run's result (`npx agenttwin --yes --json`) into what a pull request shows: a plain summary for the
 * job page and the PR comment, the check's outcome, and its outputs. No network calls; posting the comment is the
 * workflow's step, with the token the workflow grants.
 *   node report.mjs <result.json> <exit-code> [fail-on]
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

export const MARKER = '<!-- agenttwin-check -->';

/** The outcome a person reads first, and whether the check fails. failOn: "findings" (default), "incomplete" or "never". */
export function outcome(result, exitCode, failOn = 'findings') {
  if (!result) return { state: 'couldnt-run', headline: `Couldn't run: AgentTwin stopped before writing a result (exit ${exitCode}).`, fail: failOn === 'incomplete' };
  const serious = (result.findings ?? []).filter(f => f.severity !== 'low');
  const state = result.status === 'findings' || result.status === 'partially-fixed' ? 'findings'
    : result.status === 'passed' || result.status === 'fixed' ? 'tested' : 'partly-tested';
  const headline = state === 'findings' ? `${serious.length} problem${serious.length === 1 ? '' : 's'} found in ${result.workflow?.title ?? 'the workflow'}.`
    : state === 'tested' ? `Tested ${result.workflow?.title ?? 'the workflow'}: clean run and every fault passed.`
    : `Partly tested ${result.workflow?.title ?? 'the workflow'}: some calls could not be checked.`;
  const fail = failOn === 'never' ? false : failOn === 'incomplete' ? state !== 'tested' : state === 'findings';
  return { state, headline, fail };
}

const money = (n, currency = 'USD') => new Intl.NumberFormat('en-US', { style: 'currency', currency }).format(n);
const cell = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 300);

export function markdown(result, exitCode, failOn) {
  const o = outcome(result, exitCode, failOn);
  const icon = o.state === 'tested' ? '✅' : o.state === 'findings' ? '❌' : '⚠️';
  const lines = [MARKER, `### ${icon} AgentTwin`, '', o.headline, ''];
  if (!result) return lines.join('\n');
  const serious = (result.findings ?? []).filter(f => f.severity !== 'low');
  if (serious.length) {
    lines.push('| Problem | Severity | Cost (from this run) |', '| --- | --- | --- |');
    for (const f of serious.slice(0, 10)) {
      const cost = (result.cost ?? []).find(c => c.title === f.title)?.estimate;
      lines.push(`| ${cell(f.title)} | ${cell(f.severity)} | ${cost?.perIncident ? money(cost.perIncident, cost.currency) + ' each time' : '—'} |`);
    }
    lines.push('');
  }
  if (result.fix?.status === 'proposed' || result.fix?.applied) lines.push(`**Fix:** ${cell(result.fix.title ?? 'see the run')} (${result.fix.status}).`, '');
  const gaps = (result.gaps ?? []).filter(g => g.calls > 0);
  if (gaps.length) lines.push(`Not checked: ${gaps.map(g => g.title).join(', ')} (no twin yet).`, '');
  lines.push(`<sub>Workflow: \`${cell(result.workflow?.entrypoint ?? result.workflow?.title)}\` · seed ${cell(result.seed)} · rerun locally with \`npx agenttwin\`</sub>`);
  return lines.join('\n');
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file, code = '0', failOn = 'findings'] = process.argv.slice(2);
  let result;
  try { result = JSON.parse(readFileSync(file, 'utf8')); } catch { result = undefined; }
  const o = outcome(result, Number(code), failOn), body = markdown(result, Number(code), failOn);
  writeFileSync('agenttwin-comment.md', body + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, body + '\n');
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `state=${o.state}\nfail=${o.fail}\n`);
  console.log(o.headline);
}
