#!/usr/bin/env node
/**
 * Turns `agenttwin gate --json` into the GitHub check summary, PR comment, outputs and optional check run.
 * Only fixed/clean succeeds. still-failing fails. could-not-verify and blocked are action_required;
 * neither is ever reported as success or neutral, and both carry the named cause.
 * not-set-up is the one neutral state: the base branch has no merged contract, so the pull request was not tested
 * against agreed outcomes. It never passes and never publishes a receipt or proof link.
 *   node gate-report.mjs <agenttwin-gate-result.json> <gate-exit-code> [evidence.json]
 */
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { deflateRawSync } from 'node:zlib';

export const MARKER = '<!-- agenttwin-check -->';
export const CHECK_NAME = 'AgentTwin verify gate';
export const PROOF_PAGE = 'https://agenttwin.si/proof/';
const MAX_LINK = 8000;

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
      conclusion: 'action_required',
      pass: false,
      fail: true,
      verdict,
      headline: String(gate?.headline ?? `Could not verify: ${cause}`),
      cause,
    };
  }
  if (verdict === 'not-set-up') {
    return {
      state: 'not-set-up',
      conclusion: 'neutral',
      pass: false,
      fail: false,
      verdict,
      headline: String(gate?.headline ?? `Not set up: this pull request was NOT tested against agreed outcomes — ${cause}`),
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

const ORIGIN = {
  committed: 'committed in this repository',
  'committed-verified-in-ci': 'committed in this repository, verified for this commit in CI',
  'auto-committed-oracles': 'generated in CI from outcomes this repository declares',
  'auto-agent-on-base': 'written in CI by a coding agent on the base commit, before the pull request\'s code; not reviewed by a person',
  none: 'none',
};
const code = value => `\`${cell(value).replace(/`/g, "'")}\``;

/** Repository, commit, contract and counts, then what "correct" means and what was left unchecked. */
export function evidenceMarkdown(evidence) {
  const { commit, counts, contract, coverage } = evidence;
  const tested = commit.tested ? code(commit.tested.slice(0, 12)) : 'unknown';
  const merged = commit.pullRequestHead && commit.pullRequestHead !== commit.tested;
  const workflows = counts.workflows ? `${counts.workflows.covered} of ${counts.workflows.discovered} discovered workflows · ` : '';
  const lines = [
    '| | |', '| --- | --- |',
    `| Repository | ${cell(evidence.repository ?? 'local')}${evidence.pullRequest?.number ? ` #${evidence.pullRequest.number}` : ''} |`,
    `| Commit tested | ${tested}${merged ? `${commit.containsPullRequestHead ? ', which contains' : ', not'} pull request head ${code(commit.pullRequestHead.slice(0, 12))}` : ''}${commit.base ? ` · base ${code(commit.base.slice(0, 12))}` : ''} |`,
    `| Contract | ${ORIGIN[contract.origin] ?? cell(contract.origin)} |`,
    `| ${evidence.verdict === 'not-set-up' ? 'Preview checked' : 'Checked'} | ${contract.met === false ? `${workflows}the declared outcome was not met` : `${workflows}${counts.episodes.passed}/${counts.episodes.total} episodes passed · ${counts.checks.passed}/${counts.checks.total} checks passed · ${counts.faults.fired}/${counts.faults.injected} faults fired · ${counts.regressions.passed}/${counts.regressions.total} permanent regressions passed`} |`,
    '',
  ];
  if (contract.expectations.length) {
    lines.push('**What counts as correct**', '');
    for (const e of contract.expectations.slice(0, 10)) {
      const where = e.where ? ` where ${code(JSON.stringify(e.where))}` : '';
      const source = e.source ? `${cell(e.source.kind)}: ${code(e.source.ref)}` : 'no independent source declared';
      lines.push(`- ${code(e.entry || e.episodeId)}: ${e.count}${e.change === 'new' ? ' new' : ''} in ${code(`${e.port} ${e.path}`)}${where} (${source})`);
    }
    if (contract.expectations.length > 10) lines.push(`- and ${contract.expectations.length - 10} more in the evidence file`);
    lines.push('');
  }
  if (contract.changedInPullRequest.length)
    lines.push('**This pull request changes what counts as correct. Review it:**', '', ...contract.changedInPullRequest.slice(0, 10).map(change => `- ⚠️ ${cell(change)}`), '');
  if (coverage?.uncovered.length)
    lines.push(`Not checked: ${coverage.uncovered.slice(0, 10).map(code).join(', ')}${coverage.uncovered.length > 10 ? ` and ${coverage.uncovered.length - 10} more` : ''}.`, '');
  if (evidence.alsoFailsOnBase.length && !evidence.pass)
    lines.push(`Already present on the base commit: ${evidence.alsoFailsOnBase.slice(0, 5).map(f => `${code(f.episodeId)} under ${code(f.faultId)}`).join(', ')}.`, '');
  if (evidence.nextSteps.length) lines.push('**Next step**', '', ...evidence.nextSteps.map(step => `- ${step}`), '');
  return lines;
}

/**
 * A link a customer can open to read the receipt. The receipt travels in the URL fragment, which browsers do not send.
 * None when the receipt alone would tell a different story from this check: it lacks the cause, or the tree was modified.
 */
export function proofLink(evidence) {
  if (evidence?.verdict === 'not-set-up') return undefined;
  const receipt = evidence?.receipt;
  if (!receipt?.document || receipt.recordsCause === false || evidence.commit.trackedFilesModified !== false) return undefined;
  const pull = evidence.pullRequest?.number;
  const source = evidence.repository ? `${evidence.repository}${pull ? `#${pull}` : ''}` : undefined;
  const link = `${PROOF_PAGE}#receipt=${deflateRawSync(JSON.stringify({ receipt: receipt.document, source })).toString('base64url')}`;
  return link.length <= MAX_LINK ? link : undefined;
}

export function gateMarkdown(gate, exitCode, evidence, link) {
  const o = gateOutcome(gate);
  const lines = [MARKER, `### ${icon(o.conclusion)} AgentTwin verify gate · ${o.verdict}`, '', o.headline, ''];
  if (!gate) return lines.join('\n');
  if (evidence) lines.push(...evidenceMarkdown(evidence));
  if (link && o.verdict !== 'not-set-up') lines.push(`[Open this receipt as a page you can send to a customer](${link})`, '');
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

  if (o.verdict === 'not-set-up') {
    const preview = evidence?.preview;
    lines.push('**Preview (not a pass — not set up)**', '');
    if (preview) {
      const verified = preview.contractVerified === true ? ' · contract verified' : preview.contractVerified === false ? ' · contract not verified' : '';
      lines.push(`- Preview result: \`${cell(preview.verdict)}\`${verified}`);
      if (preview.headline && preview.headline !== o.headline) lines.push(`- Preview summary: ${cell(preview.headline)}`);
      if (preview.cause) lines.push(`${preview.verdict === 'clean' || preview.verdict === 'fixed' ? '-' : '- ❌'} ${cell(preview.cause)}`);
    } else lines.push('- No automatic setup preview ran.');
    const failed = checks.filter(c => c.passed === false);
    for (const check of failed.slice(0, 10)) {
      const episode = check.episodeId ? ` on \`${cell(check.episodeId)}\`` : '';
      const values = check.expected !== undefined || check.observed !== undefined ? ` (expected ${cell(check.expected ?? '—')}, observed ${cell(check.observed ?? '—')})` : '';
      lines.push(`- ❌ ${cell(check.check)}${episode}${values}`);
    }
    const incomplete = regressions.filter(r => r.status === 'incomplete');
    for (const regression of incomplete.slice(0, 5)) lines.push(`- ⚠️ Permanent regression \`${cell(regression.id)}\` could not be verified${regression.cause ? `: ${cell(regression.cause)}` : ''}`);
    lines.push('');
  } else if (!o.pass) {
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

  if (o.verdict === 'not-set-up') {
    lines.push('<sub>No proof receipt was issued: this pull request was not tested against agreed outcomes.</sub>');
  } else if (gate.receipt && typeof gate.receipt === 'object') {
    const signed = gate.receipt.signed ? 'Ed25519 signature present, signer identity not checked' : 'unsigned (hash only)';
    lines.push(`<sub>Proof receipt: \`${cell(gate.receipt.path ?? gate.receipt.id)}\` · ${signed} · hash ${cell(String(gate.receipt.hash ?? '').slice(0, 16))} · re-check with \`npx agenttwin check-receipt ${cell(gate.receipt.path ?? '<receipt.json>')} --replay\`</sub>`);
    if (evidence?.receipt?.recordsCause === false) lines.push('', '<sub>That receipt records only that the gate was blocked. The cause above and the declared outcome are in the agenttwin-evidence artifact.</sub>');
  } else if (evidence?.withheldReceipt) {
    lines.push(`<sub>The gate wrote a ${cell(evidence.withheldReceipt.verdict)} receipt, which is withheld because this result was not accepted.</sub>`);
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
  const [file, code = '0', evidenceFile] = process.argv.slice(2);
  let evidence;
  try { evidence = JSON.parse(readFileSync(evidenceFile, 'utf8')); } catch { evidence = undefined; }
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
  // Only the page's own address is requested, and no link is shown while it does not answer.
  const candidate = proofLink(evidence);
  const link = candidate && await fetch(PROOF_PAGE, { method: 'HEAD', signal: AbortSignal.timeout(5000) }).then(r => r.ok, () => false) ? candidate : undefined;
  const body = gateMarkdown(effectiveGate, Number(code), evidence, link);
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
      `contract-origin=${evidence?.contract.origin ?? 'none'}`,
      `commit=${evidence?.commit.tested ?? ''}`,
      `proof-link=${link ?? ''}`,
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
