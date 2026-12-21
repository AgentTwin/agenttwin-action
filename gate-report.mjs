#!/usr/bin/env node
/**
 * Turns `agenttwin gate --json` into the GitHub check summary, PR comment, outputs and optional check run.
 * Only fixed/clean succeeds. still-failing fails. could-not-verify is neutral and blocked is action_required;
 * neither is ever reported as success, and both carry the named cause.
 *   node gate-report.mjs <agenttwin-gate-result.json> <gate-exit-code>
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

export const MARKER = '<!-- agenttwin-check -->';
export const CHECK_NAME = 'AgentTwin verify gate';

export function gateOutcome(gate) {
  const verdict = String(gate?.verdict ?? 'blocked');
  const cause = String(gate?.namedCause ?? gate?.headline ?? 'no named cause was recorded');
  if (verdict === 'fixed' || verdict === 'clean') {
    return {
      state: 'passed',
      conclusion: 'success',
      pass: true,
      fail: false,
      verdict,
      headline: String(gate?.headline ?? (verdict === 'fixed' ? 'Fixed: the recorded failure no longer reproduces.' : 'Clean: every check passed.')),
    };
  }
  if (verdict === 'still-failing') {
    return {
      state: 'failed',
      conclusion: 'failure',
      pass: false,
      fail: true,
      verdict,
      headline: String(gate?.headline ?? `Still failing: ${cause}`),
      cause,
    };
  }
  if (verdict === 'could-not-verify') {
    return {
      state: 'could-not-verify',
      conclusion: 'neutral',
      pass: false,
      fail: true,
      verdict,
      headline: String(gate?.headline ?? `Could not verify: ${cause}`),
      cause,
    };
  }
  if (verdict === 'blocked') {
    return {
      state: 'blocked',
      conclusion: 'action_required',
      pass: false,
      fail: true,
      verdict,
      headline: String(gate?.headline ?? `Blocked: ${cause}`),
      cause,
    };
  }
  return {
    state: 'blocked',
    conclusion: 'action_required',
    pass: false,
    fail: true,
    verdict,
    headline: `Blocked: unknown gate verdict "${verdict}"`,
    cause: `unknown gate verdict "${verdict}"`,
  };
}

const cell = s => String(s ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' ').slice(0, 300);
const icon = conclusion => conclusion === 'success' ? '✅' : conclusion === 'failure' ? '❌' : conclusion === 'action_required' ? '⛔' : '⚠️';

export function gateMarkdown(gate, exitCode) {
  const o = gateOutcome(gate);
  const lines = [MARKER, `### ${icon(o.conclusion)} AgentTwin verify gate · ${o.verdict}`, '', o.headline, ''];
  if (!gate) return lines.join('\n');
  const episodes = Array.isArray(gate.episodes) ? gate.episodes : [];
  const faults = Array.isArray(gate.faults) ? gate.faults : [];
  const regressions = Array.isArray(gate.regressions) ? gate.regressions : [];
  const checks = Array.isArray(gate.checks) ? gate.checks : [];
  lines.push('**What was checked**', '');
  if (episodes.length) {
    for (const episode of episodes.slice(0, 20)) {
      const findingText = episode.findings ? ` · ${episode.findings} finding${episode.findings === 1 ? '' : 's'}` : '';
      lines.push(`- Episode \`${cell(episode.id)}\`: ${cell(episode.status)}${findingText}`);
    }
  } else lines.push('- Contract episodes: none ran');
  lines.push(`- Injected faults: ${faults.length}${faults.length ? ` (${faults.slice(0, 10).map(f => `${cell(f.faultId)} on \`${cell(f.episodeId)}\`${f.fired === true ? ' fired' : f.fired === false ? ' did not fire' : ''}`).join('; ')})` : ''}`);
  if (regressions.length) {
    for (const regression of regressions.slice(0, 20)) {
      lines.push(`- Permanent regression \`${cell(regression.id)}\`: ${cell(regression.status)}${regression.headline ? ` — ${cell(regression.headline)}` : ''}`);
    }
  } else lines.push('- Permanent regression checks: none configured for this pull request');
  lines.push('');

  if (!o.pass) {
    lines.push('**Not verified / failed and why**', '');
    if (o.cause) lines.push(`- ${cell(o.cause)}`);
    const failed = checks.filter(c => c.passed === false);
    for (const check of failed.slice(0, 10)) {
      const episode = check.episodeId ? ` on \`${cell(check.episodeId)}\`` : '';
      const values = check.expected !== undefined || check.observed !== undefined ? ` (expected ${cell(check.expected ?? '—')}, observed ${cell(check.observed ?? '—')})` : '';
      lines.push(`- ❌ ${cell(check.check)}${episode}${values}`);
    }
    const incomplete = regressions.filter(r => r.status === 'incomplete');
    for (const regression of incomplete.slice(0, 5)) lines.push(`- ⚠️ Permanent regression \`${cell(regression.id)}\` could not be verified${regression.cause ? `: ${cell(regression.cause)}` : ''}`);
    lines.push('');
  }

  if (gate.receipt && typeof gate.receipt === 'object') {
    const signed = gate.receipt.signed ? 'signed Ed25519' : 'unsigned (hash only)';
    lines.push(`<sub>Proof receipt: \`${cell(gate.receipt.path ?? gate.receipt.id)}\` · ${signed} · hash ${cell(String(gate.receipt.hash ?? '').slice(0, 16))} · re-check with \`npx agenttwin check-receipt ${cell(gate.receipt.path ?? '<receipt.json>')} --replay\`</sub>`);
  } else if (gate) {
    lines.push(`<sub>No proof receipt was produced (gate exit ${cell(exitCode)}).</sub>`);
  }
  return lines.join('\n');
}

export function gateCheckRunBody(gate, o, summary, sha) {
  return {
    name: CHECK_NAME,
    head_sha: sha,
    status: 'completed',
    conclusion: o.conclusion,
    completed_at: new Date().toISOString(),
    output: {
      title: `${gateOutcome(gate).headline}`.slice(0, 255),
      summary: (summary ?? gateMarkdown(gate, 0)).slice(0, 65000),
    },
  };
}

async function publishCheckRun(gate, o, summary, env = process.env) {
  const token = env.AGENTTWIN_GITHUB_TOKEN ?? env.GITHUB_TOKEN;
  const repo = env.GITHUB_REPOSITORY;
  let sha = env.AT_HEAD_SHA || env.GITHUB_SHA;
  if (env.GITHUB_EVENT_PATH) {
    try {
      const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
      if (event.pull_request?.head?.sha) sha = event.pull_request.head.sha;
    } catch { /* use GITHUB_SHA */ }
  }
  if (!token || !repo || !sha) return undefined;
  const api = env.GITHUB_API_URL || 'https://api.github.com';
  const response = await fetch(`${api}/repos/${repo}/check-runs`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': 'agenttwin-check',
      'content-type': 'application/json',
    },
    body: JSON.stringify(gateCheckRunBody(gate, o, summary, sha)),
  });
  if (!response.ok) throw new Error(`GitHub check run → ${response.status}`);
  const body = await response.json();
  return { id: body.id, url: body.html_url };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [file, code = '0'] = process.argv.slice(2);
  let gate;
  try { gate = JSON.parse(readFileSync(file, 'utf8')); } catch { gate = undefined; }
  const effectiveGate = gate ?? {
    schema: 'agenttwin/verify-gate-v1',
    verdict: 'blocked',
    headline: `Blocked: AgentTwin gate did not write a result (exit ${Number(code)}).`,
    namedCause: `AgentTwin gate did not write a result (exit ${Number(code)}); inspect the gate log.`,
    episodes: [],
    faults: [],
    regressions: [],
    checks: [],
    receipt: null,
  };
  const o = gateOutcome(effectiveGate);
  const body = gateMarkdown(effectiveGate, Number(code));
  writeFileSync('agenttwin-comment.md', body + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, body + '\n');
  if (process.env.GITHUB_OUTPUT) {
    const receipt = effectiveGate.receipt?.path ?? '';
    appendFileSync(process.env.GITHUB_OUTPUT, [
      `state=${o.state}`,
      `verdict=${o.verdict}`,
      `conclusion=${o.conclusion}`,
      `pass=${o.pass}`,
      `fail=${o.fail}`,
      `cause=${String(o.cause ?? '').replace(/\n/g, ' ').slice(0, 500)}`,
      `receipt=${receipt}`,
    ].join('\n') + '\n');
  }
  try {
    const published = await publishCheckRun(effectiveGate, o, body);
    if (published?.url) console.log(`Check run: ${published.url}`);
  } catch (error) {
    console.error(`Could not publish the AgentTwin verify gate check run (${error instanceof Error ? error.message : String(error)}); grant "checks: write" to publish it.`);
  }
  console.log(o.headline);
}
