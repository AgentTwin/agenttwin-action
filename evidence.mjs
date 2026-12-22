/**
 * Pure functions behind the gate step: the guards a passing verdict must survive, and the evidence document.
 * `agenttwin/gate-evidence-v1` wraps the CLI's own `agenttwin/verify-gate-v1` result and embeds the untouched
 * `agenttwin/proof-receipt-v1` document. The receipt stays the only thing that is hashed, signed and replayed.
 */
import { gateOutcome } from './gate-report.mjs';

export const EVIDENCE_SCHEMA = 'agenttwin/gate-evidence-v1';
export const GATE_SCHEMA = 'agenttwin/verify-gate-v1';
export const RECEIPT_SCHEMA = 'agenttwin/proof-receipt-v1';

export const oneLine = (value, max = 600) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim();
  return text.length > max ? text.slice(0, max - 1) + '…' : text;
};
/** The CLI's cause without its call log, and with the two outcome failures a customer meets most said plainly. */
export function plainCause(raw, contract) {
  const text = oneLine(String(raw ?? '').replace(/;?\s*recorded calls: \[.*$/s, ''), 1000);
  const id = /episode (\S+) blocked/.exec(text)?.[1];
  const episodes = contract?.episodes ?? [];
  const episode = episodes.find(e => e.id === id) ?? (episodes.length === 1 ? episodes[0] : undefined);
  const name = episode?.entry?.path ? `${episode.entry.method} ${episode.entry.path}` : id ?? 'the workflow';
  const where = episode ? ` in ${episode.outcome.port} ${episode.outcome.path}` : '';
  const contradicted = /contradicted by the clean baseline: (\S+) "([^"]*)" expects (\d+)(?: new)?, the clean run produced (-?\d+)/.exec(text);
  if (contradicted) return `${name} should leave ${contradicted[3]} matching record${contradicted[3] === '1' ? '' : 's'}${where} and left ${contradicted[4]} (expected count from ${contradicted[1]} ${contradicted[2]})`;
  const unobserved = /baseline or observation missing: (\{[^}]*\})/.exec(text);
  if (unobserved) {
    try {
      const { status, actual, observed } = JSON.parse(unobserved[1]);
      const expected = episode ? `${episode.outcome.count} expected matching record${episode.outcome.count === 1 ? '' : 's'}` : 'expected records';
      if (observed === false) return `${name} answered HTTP ${status} but nothing was written${where}: ${actual} of ${expected}`;
    } catch { /* keep the CLI's wording */ }
  }
  return oneLine(text.replace(/^(?:episode \S+ blocked: )?(?:Error: )+/, ''));
}
const list = (items, max = 5) => items.slice(0, max).join(', ') + (items.length > max ? ` and ${items.length - max} more` : '');
const passes = gate => gate?.verdict === 'clean' || gate?.verdict === 'fixed';
const isTest = file => /(^|\/)(?:tests?|__tests__|__mocks__|e2e|spec)\//.test(file) || /\.(?:test|spec)\.[^/]+$/.test(file);
export const isSource = file => /\.(?:[cm]?[jt]sx?|py|go|rb|java|kt|rs|php|cs|sql|prisma)$/.test(file)
  && !isTest(file) && !/^(?:\.agenttwin|\.github)\//.test(file);

/** The CLI's batch rows, reduced to what coverage needs. A row's id carries its file: `route:src/app.ts#…`. */
export function workflowsFromBatch(batch) {
  return (batch?.rows ?? []).map(row => {
    const calls = Array.isArray(row.calls) ? row.calls : [];
    const own = /^[a-z][\w-]*:([^#]+)#/.exec(String(row.id))?.[1];
    const entry = row.proposal?.entry;
    return {
      id: String(row.id),
      entry: entry?.method && entry?.path ? { method: entry.method, path: entry.path } : null,
      writes: [...new Set(calls.filter(call => call.write).map(call => String(call.operation)))],
      sources: [...new Set([own, ...calls.map(call => String(call.source ?? '').replace(/:\d+$/, ''))].filter(Boolean))],
      missing: (row.gaps ?? []).map(gap => ({ field: String(gap.field), cause: oneLine(gap.cause, 300) })),
    };
  });
}

export const workflowName = workflow => workflow.entry ? `${workflow.entry.method} ${workflow.entry.path}` : workflow.id;
const barePath = path => String(path).split('?')[0];

/** Which discovered workflows the contract exercises, and which changed files no discovered workflow accounts for. */
export function coverage(workflows, contract, changedFiles) {
  const episodes = contract?.episodes ?? [];
  const covers = workflow => episodes.some(({ entry }) => entry?.kind === 'http'
    ? !!workflow.entry && entry.method === workflow.entry.method && barePath(entry.path) === barePath(workflow.entry.path)
    : entry?.workflow === workflow.id);
  const covered = workflows.filter(covers);
  const uncovered = workflows.filter(workflow => !covers(workflow));
  const changedSources = (changedFiles ?? []).filter(isSource);
  const changesState = workflow => workflow.writes.length > 0 || workflow.entry?.method !== 'GET';
  return {
    discovered: workflows.length,
    covered: covered.map(workflowName),
    uncovered: uncovered.map(workflowName),
    uncoveredChanged: uncovered.filter(workflow => changesState(workflow)
      && workflow.sources.some(file => changedSources.includes(file))).map(workflowName),
    uncoveredWrites: uncovered.filter(changesState).map(workflowName),
    untracedChanges: changedSources.filter(file => !workflows.some(workflow => workflow.sources.includes(file))),
  };
}

/**
 * Why a clean or fixed gate result still cannot be shown as a pass; undefined when it can.
 * Nothing here turns a failing verdict into a passing one.
 */
export function passProblem({ gate, exitCode, contract, receipt, receiptCheck, checkout, onboarding, workflowCoverage, changedFiles, contractChanges = [] }) {
  if (!passes(gate)) return undefined;
  if (exitCode !== 0) return `the gate reported ${gate.verdict} but exited ${exitCode}`;
  if (!gate.repo?.commit) return 'the gate did not record which commit it tested';
  if (gate.head !== gate.repo.commit)
    return `the gate was asked about ${oneLine(gate.head ?? 'an unknown commit', 40)} but the checked-out code is ${gate.repo.commit}`;
  if (checkout?.containsPullRequestHead === false)
    return `the checked-out commit ${gate.repo.commit} does not contain the pull request head ${checkout.pullRequestHead}`;
  const checks = Array.isArray(gate.checks) ? gate.checks : [];
  if (!gate.episodes?.length || !checks.length) return 'no outcome was checked';
  const failed = checks.find(check => check.passed !== true);
  if (failed) return `the gate reported ${gate.verdict} with a failed check: ${oneLine(failed.check, 200)}`;
  const unfinished = gate.episodes.find(episode => !['passed', 'fixed'].includes(episode.status));
  if (unfinished) return `episode ${unfinished.id} finished ${unfinished.status}`;
  if (!contract?.episodes?.length) return 'the contract the gate judged could not be read back';
  const assumed = contract.episodes.filter(episode => !episode.outcome?.expectationSource).map(episode => episode.id);
  if (assumed.length) return `no independent source is declared for the expected count of ${list(assumed)} (outcome.expectationSource)`;
  if (receipt?.schema !== RECEIPT_SCHEMA) return 'the gate did not write a proof receipt';
  if (receipt.verdict !== gate.verdict) return `the proof receipt records ${receipt.verdict}, the gate reported ${gate.verdict}`;
  if (receiptCheck?.result !== 'valid') return `the proof receipt did not check out: ${oneLine(receiptCheck?.detail ?? receiptCheck?.result ?? 'no result', 200)}`;
  // Verifying an edited contract here must not become a way to pass by editing it.
  if (onboarding.origin === 'committed-verified-in-ci' && contractChanges.length)
    return `this pull request changes what counts as correct (${list(contractChanges, 3)}) without a verified contract for the new expectation`;
  if (!onboarding.origin.startsWith('auto-')) return undefined;

  // A contract nobody reviewed only earns a pass for a change it demonstrably exercises.
  if (!workflowCoverage || !changedFiles) return 'the workflows this pull request changes could not be determined, so the generated contract cannot be shown to cover them';
  if (workflowCoverage.uncoveredChanged.length)
    return `this pull request changes ${list(workflowCoverage.uncoveredChanged)}, which the generated contract does not exercise`;
  if (workflowCoverage.untracedChanges.length && (workflowCoverage.uncoveredWrites.length || !workflowCoverage.discovered))
    return `${list(workflowCoverage.untracedChanges)} changed but could not be traced to a workflow, and ${workflowCoverage.uncoveredWrites.length ? `${list(workflowCoverage.uncoveredWrites)} went unchecked` : 'no workflow was discovered to compare against'}`;
  return undefined;
}

const contractObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
const MOVING_TOP_LEVEL = new Set(['verification', 'gaps', 'gapResolution']);
const IDENTIFIER = /^[A-Za-z_$][\w$-]*$/;
const plainContract = value => Array.isArray(value) ? value.map(plainContract)
  : contractObject(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, plainContract(value[key])])) : value;
// Key order in JSON is not a change to what a contract requires.
const sameContract = (a, b) => JSON.stringify(plainContract(a)) === JSON.stringify(plainContract(b));
const showContractValue = value => {
  const text = JSON.stringify(value);
  return text === undefined ? 'undefined' : text.length > 120 ? `${text.slice(0, 117)}...` : text;
};
const contractPath = (base, key) => base ? (IDENTIFIER.test(key) ? `${base}.${key}` : `${base}[${JSON.stringify(key)}]`) : key;
const stringList = value => Array.isArray(value) && value.every(item => typeof item === 'string') ? [...value].sort() : undefined;

function diffContractValue(before, after, path, changes) {
  if (sameContract(before, after)) return;
  if (contractObject(before) && contractObject(after)) {
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (path === 'repo' && key === 'commit') continue;
      const next = contractPath(path, key);
      if (!Object.hasOwn(after, key)) { changes.push(`${next} removed (was ${showContractValue(before[key])})`); continue; }
      if (!Object.hasOwn(before, key)) { changes.push(`${next} added (${showContractValue(after[key])})`); continue; }
      diffContractValue(before[key], after[key], next, changes);
    }
    return;
  }
  if (Array.isArray(before) && Array.isArray(after)) {
    const keyed = list => list.length > 0 && list.every(item => contractObject(item) && typeof item.id === 'string') && new Set(list.map(item => item.id)).size === list.length;
    if (keyed(before) && keyed(after)) {
      const byId = new Map(before.map(item => [item.id, item]));
      const afterById = new Map(after.map(item => [item.id, item]));
      for (const [id, item] of byId) {
        const next = contractPath(path, id);
        if (!afterById.has(id)) { changes.push(`${next} removed (was ${showContractValue(item)})`); continue; }
        diffContractValue(item, afterById.get(id), next, changes);
      }
      for (const [id, item] of afterById) if (!byId.has(id)) changes.push(`${contractPath(path, id)} added (${showContractValue(item)})`);
      return;
    }
    const count = Math.max(before.length, after.length);
    for (let i = 0; i < count; i++) {
      const next = `${path}[${i}]`;
      if (i >= after.length) { changes.push(`${next} removed (was ${showContractValue(before[i])})`); continue; }
      if (i >= before.length) { changes.push(`${next} added (${showContractValue(after[i])})`); continue; }
      diffContractValue(before[i], after[i], next, changes);
    }
    return;
  }
  changes.push(`${path} changed (${showContractValue(before)} → ${showContractValue(after)})`);
}

function episodeContractChanges(before, after, id, changes) {
  const base = `episodes.${id}`;
  if (before.faults !== undefined || after.faults !== undefined) {
    if (before.faults === undefined) changes.push(`${base}.faults added (${showContractValue(after.faults)})`);
    else if (after.faults === undefined) changes.push(`${base}.faults removed (was ${showContractValue(before.faults)})`);
    else {
      const was = stringList(before.faults) ?? [], is = stringList(after.faults) ?? [];
      if (JSON.stringify(was) !== JSON.stringify(is)) changes.push(`${base}.faults changed (${showContractValue(was)} → ${showContractValue(is)})`);
    }
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === 'id' || key === 'faults') continue;
    const next = contractPath(base, key);
    if (!Object.hasOwn(before, key)) { changes.push(`${next} added (${showContractValue(after[key])})`); continue; }
    if (!Object.hasOwn(after, key)) { changes.push(`${next} removed (was ${showContractValue(before[key])})`); continue; }
    diffContractValue(before[key], after[key], next, changes);
  }
}

/** What a pull request changed about what counts as correct in `.agenttwin/contract.json`: every field except what
 *  legitimately moves (`repo.commit`, `verification`, `gaps`, `gapResolution`) and a new episode. Always shown. */
export function expectationChanges(before, after) {
  if (!contractObject(before) || !contractObject(after)) return [];
  const changes = [];
  const beforeEpisodes = Array.isArray(before.episodes) ? before.episodes : [];
  const afterEpisodes = Array.isArray(after.episodes) ? after.episodes : [];
  if (Array.isArray(before.episodes) || Array.isArray(after.episodes)) {
    const byId = new Map(afterEpisodes.filter(contractObject).map(episode => [String(episode.id), episode]));
    for (const episode of beforeEpisodes) {
      if (!contractObject(episode)) continue;
      const id = String(episode.id);
      const now = byId.get(id);
      if (!now) { changes.push(`episode ${id} was removed`); continue; }
      episodeContractChanges(episode, now, id, changes);
    }
  }
  for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (key === 'episodes' || MOVING_TOP_LEVEL.has(key)) continue;
    if (!Object.hasOwn(before, key)) { changes.push(`${contractPath('', key)} added (${showContractValue(after[key])})`); continue; }
    if (!Object.hasOwn(after, key)) { changes.push(`${contractPath('', key)} removed (was ${showContractValue(before[key])})`); continue; }
    diffContractValue(before[key], after[key], key, changes);
  }
  return changes;
}

const expectation = episode => ({
  episodeId: episode.id,
  entry: episode.entry?.kind === 'http' ? `${episode.entry.method} ${episode.entry.path}` : String(episode.entry?.workflow ?? ''),
  statement: String(episode.outcome?.expect ?? ''),
  port: episode.outcome?.port ?? null,
  path: episode.outcome?.path ?? null,
  where: episode.outcome?.where ?? null,
  count: episode.outcome?.count ?? null,
  change: episode.outcome?.change ?? 'total',
  source: episode.outcome?.expectationSource ?? null,
});

function counts(gate, workflowCoverage) {
  const by = (items, test) => (items ?? []).filter(test).length;
  return {
    workflows: workflowCoverage
      ? { discovered: workflowCoverage.discovered, covered: workflowCoverage.covered.length, uncovered: workflowCoverage.uncovered.length }
      : null,
    episodes: { total: gate.episodes?.length ?? 0, passed: by(gate.episodes, e => e.status === 'passed') },
    checks: { total: gate.checks?.length ?? 0, passed: by(gate.checks, c => c.passed === true), failed: by(gate.checks, c => c.passed !== true) },
    faults: { injected: gate.faults?.length ?? 0, fired: by(gate.faults, f => f.fired === true), findingsReplayed: by(gate.faults, f => f.findingConfirmed === true) },
    regressions: { total: gate.regressions?.length ?? 0, passed: by(gate.regressions, r => r.status === 'pass') },
  };
}

export function nextSteps(gate, onboarding) {
  if (gate.verdict === 'not-set-up') return onboarding.nextSteps?.length ? onboarding.nextSteps : [
    'Run `npx agenttwin contract` with your coding agent, review the expected outcomes it declares, and commit .agenttwin/contract.json with .agenttwin/contract-results.json on the base branch.',
  ];
  if (passes(gate)) return [];
  if (gate.verdict === 'still-failing') return ['Fix the failing outcome named above and push again.'];
  if (onboarding.nextSteps?.length) return onboarding.nextSteps;
  return ['Resolve the named cause, then push again. `npx agenttwin contract` shows the same gaps locally with a suggested fix for each.'];
}

export function buildEvidence({ gate, rawVerdict, rawCause, withheldReceipt, contract, receipt, receiptCheck, onboarding, checkout, workflowCoverage, changedFiles, contractChanges, context, preview = null, baseTip = null, createdAt = new Date().toISOString() }) {
  const outcome = gateOutcome(gate);
  const causeAdded = !!onboarding.attempted && !onboarding.ready;
  const notSetUp = gate.verdict === 'not-set-up';
  return {
    schema: EVIDENCE_SCHEMA,
    createdAt,
    repository: context.repository ?? null,
    pullRequest: context.pullRequest ?? null,
    workflowRun: context.workflowRun ?? null,
    commit: {
      tested: gate.repo?.commit ?? null,
      base: gate.base ?? null,
      baseTip: baseTip ?? null,
      pullRequestHead: checkout?.pullRequestHead ?? null,
      containsPullRequestHead: checkout?.containsPullRequestHead ?? null,
      trackedFilesModified: gate.repo?.dirty ?? null,
    },
    verdict: outcome.verdict,
    conclusion: outcome.conclusion,
    pass: outcome.pass,
    cause: outcome.cause ?? null,
    causeDetail: rawCause && rawCause !== outcome.cause ? oneLine(rawCause, 4000) : null,
    gateVerdict: rawVerdict ?? null,
    preview: preview ?? null,
    contract: {
      origin: onboarding.origin,
      expectationsDeclaredAt: onboarding.expectationsDeclaredAt ?? null,
      sha256: gate.contract?.sha256 ?? null,
      verified: gate.contract?.verified === true,
      comparedWithBase: gate.contract?.comparedWithBase ?? null,
      met: notSetUp
        ? (onboarding.unmet || preview?.verdict === 'still-failing' ? false : null)
        : outcome.pass ? true : onboarding.unmet ? false : null,
      expectations: (contract?.episodes ?? []).map(expectation),
      changedInPullRequest: contractChanges ?? [],
    },
    onboarding: { mode: onboarding.mode, attempted: onboarding.attempted, steps: onboarding.steps },
    counts: counts(gate, workflowCoverage),
    coverage: workflowCoverage ? { ...workflowCoverage, changedFiles: changedFiles ?? null } : null,
    episodes: gate.episodes ?? [],
    faults: gate.faults ?? [],
    regressions: gate.regressions ?? [],
    checks: gate.checks ?? [],
    alsoFailsOnBase: onboarding.baseFindings ?? [],
    nextSteps: nextSteps(gate, onboarding),
    receipt: receipt
      ? { path: gate.receipt.path, recordsCause: outcome.pass || !causeAdded, check: receiptCheck?.result ?? 'not-checked', signature: gate.receipt.signed === true ? 'present' : 'none', signerVerified: false, document: receipt }
      : null,
    withheldReceipt: withheldReceipt ? { id: withheldReceipt.id, verdict: rawVerdict } : null,
    replay: receipt && gate.repo?.commit
      ? {
          commit: gate.repo.commit,
          agenttwinVersion: receipt.agenttwinVersion,
          files: '.agenttwin/ from the agenttwin-evidence artifact, copied over a full clone at that commit',
          command: `npx agenttwin@${receipt.agenttwinVersion} check-receipt ${gate.receipt.path} --replay`,
        }
      : null,
  };
}
