#!/usr/bin/env node
/**
 * The gate step: judge the pull request, onboarding the repository first when it has no verified contract.
 *
 *  1. `agenttwin gate`. A verified committed contract is judged exactly as it always was, when the base branch tip
 *     has a contract.
 *  2. A committed contract that is not verified for this commit is pinned to it and verified as written. Its expected
 *     outcomes are never edited, and no agent is asked to rewrite them.
 *  3. With no contract, use one built from oracles the repository commits (`contract --batch`). Failing that, a coding
 *     agent signed in on the runner writes one on the BASE commit, before the pull request's code is in front of it,
 *     and that contract is then verified on the pull request.
 *  4. When the current base branch tip has no merged contract, the result is `not-set-up`: neutral, job green, never a
 *     pass, receipt or proof link. Automatic setup may still run as above as a neutral preview (including failures),
 *     and its generated contract stays in the evidence artifact to commit. A first-contract pull request follows the
 *     same rule and shows in its preview whether the contract verified. Earlier steps still fail closed when the base
 *     cannot be read or resolved, when a branch predates setup (update your branch), or when it deletes the contract.
 *
 * An expected count is only ever declared. Nothing here writes an observed count into a contract, and the CLI's
 * suggested patches, which carry observed counts, are ignored.
 *
 *   node gate.mjs <output-dir>     (inputs arrive as AT_* variables, see action.yml)
 */
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { GATE_SCHEMA, buildEvidence, coverage, expectationChanges, oneLine, passProblem, plainCause, workflowName, workflowsFromBatch } from './evidence.mjs';
import { gateOutcome } from './gate-report.mjs';

const CONTRACT = '.agenttwin/contract.json';
const RESULTS = '.agenttwin/contract-results.json';
const AGENT_ATTEMPTS = 2;
const here = dirname(fileURLToPath(import.meta.url));

/** The CLI to run: a published version, or with `source` the CLI in the same checkout as this action. */
export function cliCommand(env = process.env) {
  if (env.AT_CLI) return JSON.parse(env.AT_CLI);
  const version = env.AT_VERSION || 'latest';
  if (version !== 'source') return ['npx', '--yes', `agenttwin@${version}`];
  const root = resolve(here, '../../..');
  const cli = join(root, 'packages/cli');
  const tsx = join(cli, 'node_modules/.bin/tsx');
  const toLog = { stdio: ['ignore', 2, 2] };
  if (!existsSync(tsx)) execFileSync('npm', ['ci', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: cli, ...toLog });
  if (!existsSync(join(root, 'packages/twins/dist/catalog.json'))) execFileSync(process.execPath, [join(root, 'packages/twins/scripts/build.mjs')], toLog);
  return [tsx, join(cli, 'src/cli.ts')];
}

export function cliRunner(command, log = () => {}) {
  return (args, cwd) => new Promise(done => {
    log(`$ agenttwin ${args.join(' ')}`);
    const child = spawn(command[0], [...command.slice(1), ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '', stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-20000); });
    const finish = code => {
      if (stderr.trim()) log(stderr.trimEnd());
      let json;
      try { json = JSON.parse(stdout.slice(stdout.indexOf('{'))); } catch { /* reported by the caller as no result */ }
      done({ code, json, stderr });
    };
    child.on('error', error => { stderr += error.message; finish(127); });
    child.on('close', code => finish(code ?? 1));
  });
}

const git = (cwd, ...args) => {
  try { return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).trim(); }
  catch { return undefined; }
};
const readJson = file => { try { return JSON.parse(readFileSync(file, 'utf8')); } catch { return undefined; } };
const short = sha => String(sha ?? '').slice(0, 12);
const passesVerdict = gate => gate?.verdict === 'clean' || gate?.verdict === 'fixed';

/**
 * Resolve the current base branch tip and read the contract at `./.agenttwin/contract.json` from the working
 * directory. A missing file is `none`; anything that cannot be resolved or read is `unreadable`, never "not set up".
 */
function baseTipInfo(cwd, { base, context = {}, env = process.env } = {}) {
  const resolve = ref => git(cwd, 'rev-parse', '--verify', `${ref}^{commit}`);
  const tryRefs = refs => {
    for (const ref of refs) {
      const sha = resolve(ref);
      if (sha) return { sha, ref };
    }
    return undefined;
  };
  let found;
  if (base) {
    const sha = resolve(base);
    if (!sha) return { state: 'unreadable', tip: null, cause: `the base ${base} could not be resolved, so the base branch contract could not be checked` };
    found = { sha, ref: base };
  } else if (env.GITHUB_BASE_REF) {
    const envBase = env.GITHUB_BASE_REF;
    found = tryRefs([`refs/remotes/origin/${envBase}`, `origin/${envBase}`, `refs/heads/${envBase}`, envBase]);
    if (!found && context.pullRequest?.base) {
      const sha = resolve(context.pullRequest.base);
      if (sha) found = { sha, ref: 'pull request base' };
    }
    if (!found) return { state: 'unreadable', tip: null, cause: `the base branch ${envBase} could not be resolved, so the base branch contract could not be checked (fetch-depth: 0 is required)` };
  } else if (context.pullRequest?.base) {
    const sha = resolve(context.pullRequest.base);
    if (!sha) return { state: 'unreadable', tip: null, cause: `the pull request base commit ${short(context.pullRequest.base)} could not be resolved, so the base branch contract could not be checked (fetch-depth: 0 is required)` };
    found = { sha, ref: 'pull request base' };
  } else {
    found = tryRefs(['refs/remotes/origin/HEAD', 'origin/HEAD', 'refs/remotes/origin/main', 'origin/main', 'refs/remotes/origin/master', 'origin/master', 'refs/heads/main', 'main', 'refs/heads/master', 'master']);
    if (!found) return { state: 'unreadable', tip: null, cause: 'no base branch tip could be resolved, so the base branch contract could not be checked (fetch-depth: 0 is required)' };
  }
  const { sha: tip, ref: source } = found;
  const listed = git(cwd, 'ls-tree', '--name-only', tip, '--', CONTRACT);
  if (listed === undefined) return { state: 'unreadable', tip, source, cause: `the base branch tip ${short(tip)} could not be read, so the base branch contract could not be checked` };
  if (!listed) return { state: 'none', tip, source };
  const text = git(cwd, 'show', `${tip}:./${CONTRACT}`);
  if (text === undefined) return { state: 'unreadable', tip, source, cause: `the contract at the base branch tip ${short(tip)} could not be read` };
  let raw;
  try { raw = JSON.parse(text); } catch (error) {
    return { state: 'unreadable', tip, source, cause: `the contract at the base branch tip ${short(tip)} is not valid JSON: ${oneLine(error instanceof Error ? error.message : String(error), 200)}` };
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !Array.isArray(raw.episodes))
    return { state: 'unreadable', tip, source, cause: `the contract at the base branch tip ${short(tip)} is not a contract` };
  return { state: 'contract', tip, source, contract: raw };
}

function notSetUpDetails({ hadContract, preview, onboarding }) {
  const previewFailed = !!preview && preview.verdict !== 'clean' && preview.verdict !== 'fixed';
  const verified = preview?.contractVerified === true;
  const generated = onboarding.origin.startsWith('auto-');
  const setupFailed = onboarding.attempted && !onboarding.ready;
  let reason, nextStep, steps;
  if (hadContract) {
    if (verified) {
      reason = 'this PR adds the first contract and it verified, but no contract is merged on the base branch';
      nextStep = 'merge this PR to enable the gate';
      steps = [
        'Merge this pull request\'s .agenttwin/contract.json and .agenttwin/contract-results.json into the base branch; later pull requests will be judged against agreed outcomes.',
        ...(previewFailed ? ['The preview above found a problem; review it before merging the contract.'] : []),
      ];
    } else {
      reason = 'this PR adds the first contract but it did not verify, and no contract is merged on the base branch';
      nextStep = 'fix and merge .agenttwin/contract.json to enable the gate';
      steps = ['Run `npx agenttwin contract` locally with your coding agent, fix the verification error shown above, and commit .agenttwin/contract.json with .agenttwin/contract-results.json so the contract can be merged and later pull requests judged.'];
    }
  } else if (generated && verified) {
    reason = `no contract is merged on the base branch${previewFailed ? ` (preview ${preview.verdict})` : ''}`;
    nextStep = previewFailed
      ? 'review the preview and commit the generated contract from agenttwin-evidence to enable the gate'
      : 'commit the generated contract from the agenttwin-evidence artifact to enable the gate';
    steps = [
      'Review the automatic setup preview above. The agenttwin-evidence artifact holds the generated `.agenttwin/contract.json` and `.agenttwin/contract-results.json`; commit both on the base branch to finish setup and enable the required check.',
      ...(previewFailed ? ['The preview found a failure; fix it before committing the contract.'] : []),
    ];
  } else if (generated) {
    reason = 'no contract is merged on the base branch (generated contract did not verify)';
    nextStep = 'fix it in agenttwin-evidence and commit .agenttwin/contract.json to enable the gate';
    steps = ['Review the automatic setup preview failure above. The agenttwin-evidence artifact holds the generated contract as `unmet-contract.json`; fix it with `npx agenttwin contract` locally, then commit .agenttwin/contract.json with .agenttwin/contract-results.json on the base branch to finish setup.'];
  } else if (setupFailed) {
    reason = 'no contract is merged on the base branch; automatic setup failed';
    nextStep = 'run npx agenttwin contract locally and commit .agenttwin/contract.json to enable the gate';
    steps = ['Automatic setup did not produce a verified contract. Run `npx agenttwin contract` with your coding agent, review the expected outcomes it declares, and commit .agenttwin/contract.json with .agenttwin/contract-results.json on the base branch to finish setup.'];
  } else {
    reason = onboarding.mode === 'off'
      ? 'no contract is merged on the base branch and automatic setup is off'
      : 'no contract is merged on the base branch';
    nextStep = 'run npx agenttwin contract locally and commit .agenttwin/contract.json to enable the gate';
    steps = ['Run `npx agenttwin contract` with your coding agent, review the expected outcomes it declares, and commit .agenttwin/contract.json with .agenttwin/contract-results.json on the base branch. Later pull requests will be judged against agreed outcomes.'];
  }
  const headline = `Not set up: this pull request was NOT tested against agreed outcomes — ${reason}; ${nextStep}`;
  const previewCause = previewFailed ? preview.cause : null;
  const namedCause = previewCause ? `${reason}; preview ${preview.verdict}: ${oneLine(previewCause, 500)}` : reason;
  return {
    headline: headline.length > 255 ? headline.slice(0, 254) + '…' : headline,
    namedCause,
    nextSteps: [...steps, 'This preview is not a pass and remains neutral while the base branch has no merged contract.'],
  };
}

/** Contracts are written only as regular files in a real .agenttwin folder, never through a link the repository supplies. */
function writeContract(cwd, contract) {
  const dir = join(cwd, '.agenttwin');
  if (!existsSync(dir)) mkdirSync(dir);
  const file = join(cwd, CONTRACT);
  if (lstatSync(dir).isSymbolicLink() || lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink())
    throw Error('.agenttwin or .agenttwin/contract.json is a symbolic link');
  writeFileSync(file, JSON.stringify(contract, null, 2) + '\n');
}

const gapCause = (status, contract) => {
  const gaps = status.json?.gaps ?? [];
  if (gaps.length) return oneLine(gaps.slice(0, 3).map(gap => plainCause(gap.detail ? `${gap.cause}: ${gap.detail}` : gap.cause, contract)).join('; '));
  return plainCause(status.json?.couldNotRun ?? status.json?.message ?? (status.stderr.trim().split('\n').at(-1) || `agenttwin exited ${status.code} without a result`), contract);
};

/** Whether the checkout contains the pull request's head. GitHub's default checkout is a merge commit that has it as a parent. */
export function checkoutInfo(cwd, pullRequestHead) {
  if (!pullRequestHead) return { pullRequestHead: null, containsPullRequestHead: null };
  const head = git(cwd, 'rev-parse', 'HEAD');
  const parents = (git(cwd, 'cat-file', '-p', 'HEAD') ?? '').split('\n\n')[0].split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice(7));
  return {
    pullRequestHead,
    containsPullRequestHead: head === pullRequestHead || parents.includes(pullRequestHead)
      || git(cwd, 'merge-base', '--is-ancestor', pullRequestHead, 'HEAD') !== undefined,
  };
}

async function verifyCommitted({ cwd, cli, head, onboarding }) {
  const file = join(cwd, CONTRACT);
  const original = readFileSync(file);
  onboarding.origin = 'committed';
  const contract = readJson(file);
  if (!contract?.repo) return undefined;
  if (contract.repo.commit !== head) {
    const { verification, ...declared } = contract;
    writeContract(cwd, { ...declared, repo: { ...contract.repo, commit: head } });
    onboarding.steps.push({ step: 'pin-committed-contract', outcome: 'done', detail: `repo.commit ${short(contract.repo.commit)} → ${short(head)}; nothing else changed` });
  }
  const status = await cli(['contract', '--json'], cwd);
  const verified = status.json?.contractVerified === true;
  onboarding.steps.push({ step: 'verify-committed-contract', outcome: verified ? 'verified' : 'not-verified', ...(verified ? {} : { detail: gapCause(status, contract) }) });
  if (verified) { onboarding.origin = 'committed-verified-in-ci'; onboarding.expectationsDeclaredAt = head; onboarding.ready = true; return undefined; }
  writeFileSync(file, original);
  return `the committed contract could not be verified on ${short(head)}: ${gapCause(status, contract)}`;
}

/** Verify a contract this step just wrote. One that does not hold is removed again and kept only as evidence of what was expected. */
async function verifyWritten({ cwd, cli, contract, step, onboarding }) {
  writeContract(cwd, contract);
  const status = await cli(['contract', '--json'], cwd);
  const verified = status.json?.contractVerified === true;
  onboarding.steps.push({ step, outcome: verified ? 'verified' : 'not-verified', ...(verified ? {} : { detail: gapCause(status, contract) }) });
  if (verified) { onboarding.ready = true; return undefined; }
  onboarding.unmet = contract;
  rmSync(join(cwd, CONTRACT), { force: true });
  return gapCause(status, contract);
}

async function authorOnBase({ cwd, cli, tmp, base, head, onboarding }) {
  const step = 'author-on-base';
  const stop = detail => { onboarding.steps.push({ step, outcome: 'not-attempted', detail }); return { cause: detail }; };
  if (!base) return stop('the base commit is not in this checkout, so nothing could declare an expectation independently of the pull request (check out with fetch-depth: 0)');
  if (base === head) return stop('the tested commit has no separate base commit, so an expectation written now would come from the code under test');
  const tree = join(tmp, `agenttwin-base-${short(base)}`);
  rmSync(tree, { recursive: true, force: true });
  if (git(cwd, 'worktree', 'add', '--detach', tree, base) === undefined) return stop(`the base commit ${short(base)} could not be checked out`);
  try {
    const dir = join(tree, git(cwd, 'rev-parse', '--show-prefix') ?? '');
    if (!existsSync(dir)) return stop(`the working directory does not exist on the base commit ${short(base)}`);
    let status, contract;
    for (let attempt = 1; attempt <= AGENT_ATTEMPTS; attempt++) {
      status = await cli(['contract', '--auto', '--local', '--json'], dir);
      contract = readJson(join(dir, CONTRACT));
      if (contract || /contract session/.test(String(status.json?.couldNotRun))) break;
    }
    const onBase = status.json?.contractVerified === true;
    const said = gapCause(status, contract).replace(/\s*Error: ENOENT: no such file or directory, lstat .*$/, '');
    const refused = /contract session (?:unavailable|sign-in-required)/.test(said) ? 'no coding agent is signed in on this runner'
      : /contract session usage-limited/.test(said) ? 'the coding agent on this runner has reached its usage limit' : oneLine(said, 400);
    onboarding.steps.push({ step, outcome: onBase ? 'verified' : contract ? 'declared' : 'no-contract', detail: onBase ? `verified on base ${short(base)}` : refused });
    if (!contract) return { cause: `no contract was written on base ${short(base)}: ${refused}` };
    const assumed = (contract.episodes ?? []).filter(episode => !episode.outcome?.expectationSource).map(episode => episode.id);
    if (assumed.length) return { cause: `the generated contract declares no independent source for the expected count of ${assumed.join(', ')}` };
    for (const port of contract.ports ?? [])
      if (port.kind === 'http' && port.twin?.source === 'generated')
        cpSync(join(dir, '.agenttwin/twins', port.id), join(cwd, '.agenttwin/twins', port.id), { recursive: true });
    onboarding.baseFindings = (readJson(join(dir, RESULTS))?.workflows ?? [])
      .flatMap(row => (row.findings ?? []).map(finding => ({ episodeId: row.episode?.id ?? row.workflow?.id, faultId: finding.faultId })));
    const { verification, ...declared } = contract;
    onboarding.origin = 'auto-agent-on-base';
    onboarding.expectationsDeclaredAt = base;
    onboarding.nextSteps = ['Fix the outcome named above and push again. If the expected outcome itself is wrong, commit a reviewed contract. See docs/GITHUB_GATE.md.'];
    const problem = await verifyWritten({ cwd, cli, contract: { ...declared, repo: { ...contract.repo, commit: head } }, step: 'verify-on-pull-request', onboarding });
    if (!problem) return {};
    return { declared: true, cause: onBase
      ? `the outcome declared and met on base ${short(base)} is not met by this pull request: ${problem}`
      : `the outcome declared on base ${short(base)} is not met by this pull request: ${problem} (the base did not meet it either: ${refused})` };
  } catch (error) {
    return stop(oneLine(error instanceof Error ? error.message : error));
  } finally {
    git(cwd, 'worktree', 'remove', '--force', tree);
    rmSync(tree, { recursive: true, force: true });
    git(cwd, 'worktree', 'prune');
  }
}

async function onboardFresh(ctx) {
  const { cwd, cli, base, head, onboarding } = ctx;
  const forkedAt = base && head && base !== head ? git(cwd, 'merge-base', base, head) ?? base : base;
  if (forkedAt && git(cwd, 'cat-file', '-e', `${forkedAt}:./${CONTRACT}`) !== undefined) {
    onboarding.nextSteps = [`Restore ${CONTRACT}, or remove it on the base branch in a reviewed change of its own.`];
    return { cause: `this pull request deletes ${CONTRACT}, which its base ${short(forkedAt)} is judged by` };
  }
  const batch = await cli(['contract', '--batch', '--json'], cwd);
  const known = batch.json?.schema === 'agenttwin/contract-batch-v1';
  const workflows = known ? workflowsFromBatch(batch.json) : undefined;
  const shared = known ? (batch.json.gaps ?? []).map(gap => `${gap.field}: ${oneLine(gap.cause, 200)}`) : [gapCause(batch)];
  onboarding.steps.push({ step: 'discover-workflows', outcome: known ? `${workflows.length} found` : 'failed',
    ...(shared.length ? { detail: shared.slice(0, 5).join('; ') } : {}) });

  if (batch.json?.apply?.kind === 'write-json' && batch.json.apply.file === CONTRACT) {
    // The repository's own oracle has the last word: when it is not met, no agent gets to declare a different one.
    onboarding.origin = 'auto-committed-oracles';
    onboarding.expectationsDeclaredAt = head;
    const problem = await verifyWritten({ cwd, cli, contract: batch.json.apply.value, step: 'verify-committed-oracles', onboarding });
    return { workflows, ...(problem ? { cause: `the outcomes declared in .agenttwin/batch.json are not met: ${problem}` } : {}) };
  }

  const authored = await authorOnBase(ctx);
  if (!authored.cause || authored.declared) return { workflows, cause: authored.cause };
  const undeclared = (workflows ?? []).filter(workflow => workflow.missing.some(gap => gap.field.startsWith('oracle')));
  const names = undeclared.slice(0, 5).map(workflowName).join(', ') + (undeclared.length > 5 ? ` and ${undeclared.length - 5} more` : '');
  onboarding.nextSteps = [
    `Run \`npx agenttwin contract\` with your coding agent, review the expected outcomes it declares, and commit ${CONTRACT} with ${RESULTS}.`,
    'Or sign a coding agent in on the runner, so the gate can declare them on the base commit. See docs/GITHUB_GATE.md.',
  ];
  return { workflows, cause: undeclared.length
    ? `no independent expected outcome is declared for ${names}; ${authored.cause}`
    : `${known && !workflows.length ? 'no workflow was discovered to test' : 'no verified contract'}; ${authored.cause}` };
}

const blockedGate = (cause, git = {}) => ({
  schema: GATE_SCHEMA, base: git.base ?? null, head: git.head ?? null, repo: { commit: git.head ?? null, dirty: false },
  contract: { path: CONTRACT, sha256: null, verified: false }, episodes: [], faults: [], regressions: [], checks: [],
  verdict: 'blocked', pass: false, headline: `Blocked: ${cause}`, namedCause: cause, receipt: null,
});

export async function runGate({ cwd, tmp, cli, base, head, onboard = 'auto', context = {} }) {
  const refs = [...(base ? ['--base', base] : []), ...(head ? ['--head', head] : [])];
  const judge = async () => {
    const run = await cli(['gate', '--json', ...refs], cwd);
    if (run.json?.schema === GATE_SCHEMA) return run;
    const said = run.json?.message ?? gapCause(run);
    const cause = /unknown command:? gate/i.test(said)
      ? 'this agenttwin version has no verify gate; set the action input version to 0.3.50 or later, or to source'
      : `agenttwin did not return a gate result (exit ${run.code}): ${said}`;
    return { ...run, json: undefined, cause };
  };
  const onboarding = { mode: onboard, attempted: false, origin: 'none', ready: false, steps: [], baseFindings: [] };
  const hadContract = existsSync(join(cwd, CONTRACT));
  const checkout = checkoutInfo(cwd, context.pullRequest?.head);
  let run = await judge();
  let gate = run.json ?? blockedGate(run.cause, { head: git(cwd, 'rev-parse', 'HEAD') });
  let workflows, problem;
  let baseInfo = null, oldFork = null, baseUnreadable = null;

  if (run.json) {
    baseInfo = baseTipInfo(cwd, { base, context });
    if (baseInfo.state === 'contract') {
      const requestedHead = context.pullRequest?.head ? git(cwd, 'rev-parse', '--verify', `${context.pullRequest.head}^{commit}`) : undefined;
      const headCommit = requestedHead ?? gate.repo?.commit ?? git(cwd, 'rev-parse', 'HEAD');
      if (!headCommit) {
        baseInfo = { ...baseInfo, state: 'unreadable', cause: 'the pull request head could not be resolved, so its fork point and base contract could not be checked' };
      } else {
        const fork = git(cwd, 'merge-base', baseInfo.tip, headCommit);
        if (!fork) {
          baseInfo = { ...baseInfo, state: 'unreadable', cause: `the fork point of the base branch tip ${short(baseInfo.tip)} and the pull request could not be resolved` };
        } else if (fork !== baseInfo.tip) {
          const listed = git(cwd, 'ls-tree', '--name-only', fork, '--', CONTRACT);
          if (listed === undefined) baseInfo = { ...baseInfo, state: 'unreadable', cause: `the fork point ${short(fork)} could not be read, so its contract could not be checked` };
          else if (!listed) oldFork = { fork, tip: baseInfo.tip };
        }
      }
    }
    if (baseInfo.state === 'unreadable') baseUnreadable = baseInfo.cause;
  }

  if (baseUnreadable) {
    onboarding.nextSteps = ['Repair the contract on the base branch (or update your branch once it is readable), then push again.'];
  } else if (oldFork) {
    problem = `this pull request is based on ${short(oldFork.fork)}, before ${CONTRACT} was merged on the base branch ${short(oldFork.tip)}; update your branch and push again`;
    onboarding.nextSteps = [`Update your branch with the latest base branch (merge or rebase ${short(oldFork.tip)}) so it includes ${CONTRACT}, then push again.`];
    if (gate.contract?.verified) onboarding.origin = 'committed';
  } else if (gate.contract?.verified) onboarding.origin = 'committed';
  else if (run.json && onboard !== 'off') {
    onboarding.attempted = true;
    const ctx = { cwd, tmp, cli, base: gate.base, head: gate.repo.commit, onboarding };
    if (!gate.repo.commit) problem = 'the working directory is not a Git checkout';
    else if (existsSync(join(cwd, CONTRACT))) problem = await verifyCommitted(ctx);
    else ({ workflows, cause: problem } = await onboardFresh(ctx));
    if (onboarding.ready) {
      run = await judge();
      gate = run.json ?? blockedGate(run.cause, { base: gate.base, head: gate.repo.commit });
    }
  }
  const rawVerdict = run.json ? gate.verdict : null, rawCause = gate.namedCause;
  const contract = readJson(join(cwd, CONTRACT)) ?? onboarding.unmet;
  let forcedWithheld;
  if (baseUnreadable) {
    if (passesVerdict(gate) && gate.receipt) forcedWithheld = gate.receipt;
    gate = { ...gate, verdict: 'could-not-verify', pass: false, headline: `Could not verify: ${baseUnreadable}`, namedCause: baseUnreadable, receipt: null };
  } else if (problem) {
    const priorReceipt = gate.receipt, priorPass = passesVerdict(gate);
    if (priorReceipt && (!onboarding.attempted || priorPass)) {
      if (priorPass) forcedWithheld = priorReceipt;
      gate = { ...gate, receipt: null };
    }
    gate = { ...gate, verdict: 'blocked', pass: false, headline: `Blocked: ${problem}`, namedCause: problem };
  } else if (gate.verdict === 'blocked' && rawCause) {
    gate = { ...gate, headline: `Blocked: ${plainCause(rawCause, contract)}`, namedCause: plainCause(rawCause, contract) };
  }

  const receipt = gate.receipt?.path ? readJson(join(cwd, gate.receipt.path)) : undefined;
  const receiptCheck = receipt ? (await cli(['check-receipt', gate.receipt.path, '--json'], cwd)).json : undefined;
  const names = gate.base ? git(cwd, 'diff', '--name-only', '--no-renames', '--relative', gate.base, 'HEAD') : undefined;
  const changedFiles = names?.split('\n').filter(Boolean);
  const workflowCoverage = workflows ? coverage(workflows, contract, changedFiles) : undefined;
  let contractChanges = [];
  if (onboarding.origin.startsWith('committed') && gate.base) {
    // Only what the pull request changed is compared with it: a base branch that moved ahead is not a change it made.
    const forkedAt = gate.head && gate.base !== gate.head ? git(cwd, 'merge-base', gate.base, gate.head) ?? gate.base : gate.base;
    const before = git(cwd, 'show', `${forkedAt}:./${CONTRACT}`);
    try { contractChanges = expectationChanges(JSON.parse(before), contract); } catch { /* no readable contract on the base */ }
  } else if (onboarding.origin === 'auto-committed-oracles') {
    const declaredIn = ['.agenttwin/batch.json', ...(contract?.episodes ?? []).map(episode => String(episode.outcome?.expectationSource?.ref).split('#')[0])];
    contractChanges = [...new Set(declaredIn)].filter(file => changedFiles?.includes(file)).map(file => `${file}, which declares expected outcomes, was edited`);
  }
  const refused = passProblem({ gate, exitCode: run.code, contract, receipt, receiptCheck, checkout, onboarding, workflowCoverage, changedFiles, contractChanges });
  // A receipt that says clean must not circulate for a result that was not accepted.
  const withheldReceipt = forcedWithheld ?? (refused ? gate.receipt : undefined);
  if (refused) gate = { ...gate, verdict: 'could-not-verify', pass: false, headline: `Could not verify: ${refused}`, namedCause: refused, receipt: null };

  let preview = null, finalRawCause = rawCause;
  if (baseInfo?.state === 'none') {
    const previewGate = gate;
    if (onboarding.attempted || hadContract) {
      preview = {
        verdict: previewGate.verdict,
        conclusion: gateOutcome(previewGate).conclusion,
        headline: previewGate.headline,
        cause: previewGate.namedCause ?? null,
        contractVerified: previewGate.contract?.verified === true,
      };
      finalRawCause = preview.cause ?? rawCause;
    }
    const details = notSetUpDetails({ hadContract, preview, onboarding });
    onboarding.nextSteps = details.nextSteps;
    gate = { ...previewGate, verdict: 'not-set-up', pass: false, headline: details.headline, namedCause: details.namedCause, receipt: null };
  }
  const notSetUp = gate.verdict === 'not-set-up';

  return { gate, unmet: onboarding.unmet, evidence: buildEvidence({
    gate, rawVerdict, rawCause: notSetUp ? finalRawCause : rawCause,
    withheldReceipt: notSetUp ? undefined : withheldReceipt,
    contract, receipt: notSetUp ? undefined : (refused ? undefined : receipt), receiptCheck,
    onboarding, checkout, workflowCoverage, changedFiles, contractChanges, context, preview, baseTip: baseInfo?.tip ?? null,
  }) };
}

export function eventContext(env = process.env) {
  const event = env.GITHUB_EVENT_PATH ? readJson(env.GITHUB_EVENT_PATH) : undefined;
  const pr = event?.pull_request;
  return {
    repository: env.GITHUB_REPOSITORY || null,
    pullRequest: pr ? { number: pr.number ?? null, url: pr.html_url ?? null, head: pr.head?.sha ?? null, base: pr.base?.sha ?? null } : null,
    workflowRun: env.GITHUB_RUN_ID && env.GITHUB_REPOSITORY
      ? { id: env.GITHUB_RUN_ID, attempt: env.GITHUB_RUN_ATTEMPT || null, url: `${env.GITHUB_SERVER_URL || 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` }
      : null,
  };
}

/** Everything someone else needs to re-check the result: evidence, receipt, and the contract the receipt was made with. */
export function writeBundle(cwd, out, { gate, evidence, unmet }) {
  const bundle = join(out, 'agenttwin-evidence');
  rmSync(bundle, { recursive: true, force: true });
  mkdirSync(bundle, { recursive: true });
  writeFileSync(join(out, 'agenttwin-gate-result.json'), JSON.stringify(gate, null, 2) + '\n');
  writeFileSync(join(bundle, 'evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
  if (unmet) writeFileSync(join(bundle, 'unmet-contract.json'), JSON.stringify(unmet, null, 2) + '\n');
  for (const file of [CONTRACT, RESULTS, '.agenttwin/twins', gate.receipt?.path])
    if (file && existsSync(join(cwd, file))) cpSync(join(cwd, file), join(bundle, file), { recursive: true });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const out = resolve(process.argv[2] ?? '.');
  const cwd = process.cwd();
  const log = line => console.error(line);
  const context = eventContext();
  let result;
  try {
    result = await runGate({ cwd, tmp: out, cli: cliRunner(cliCommand(), log), base: process.env.AT_BASE, head: process.env.AT_HEAD, onboard: process.env.AT_ONBOARD === 'off' ? 'off' : 'auto', context });
  } catch (error) {
    const gate = blockedGate(`the gate step failed: ${oneLine(error instanceof Error ? error.message : error)}`, { head: git(cwd, 'rev-parse', 'HEAD') });
    result = { gate, evidence: buildEvidence({ gate, onboarding: { mode: process.env.AT_ONBOARD ?? 'auto', attempted: false, origin: 'none', steps: [] }, context }) };
  }
  writeBundle(cwd, out, result);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `code=${result.gate.pass ? 0 : 1}\n`);
  console.log(result.gate.headline);
}
