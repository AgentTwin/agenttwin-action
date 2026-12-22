import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { checkoutInfo, cliCommand, cliRunner, runGate, writeBundle } from './gate.mjs';
import { inflateRawSync } from 'node:zlib';
import { expectationChanges } from './evidence.mjs';
import { gateCheckRunBody, gateMarkdown, gateOutcome, proofLink } from './gate-report.mjs';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'agenttwin-gate-step-')));
after(() => rmSync(root, { recursive: true, force: true }));
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
const episode = (over = {}) => ({
  id: 'create-order', entry: { kind: 'http', method: 'POST', path: '/orders' }, faults: ['error'],
  outcome: { port: 'postgres', path: 'orders', count: 1, change: 'new', where: { reference: 'A' }, expect: 'one order', expectationSource: { kind: 'request-key', ref: 'input.reference' } },
  ...over,
});
const contractFor = (commit, episodes = [episode()]) => ({ schema: 'agenttwin/contract-v1', repo: { url: 'local', commit, app: '.' }, ports: [], episodes });
const row = (over = {}) => ({
  id: 'route:app.js#route:post:/orders@8', calls: [{ operation: 'postgres.query', write: true, source: 'app.js:9' }],
  proposal: { entry: { method: 'POST', path: '/orders' } }, gaps: [{ field: 'oracle', cause: 'Reference a committed assertion' }], ...over,
});

let repos = 0;
/** main starts at base with app.js; the pull request edits it. `files` are committed on base, `change` runs on the branch. */
function repository({ files = {}, change = () => {}, app = '.' } = {}) {
  const cwd = join(root, `repo-${++repos}`), tmp = join(root, `tmp-${repos}`);
  const appDir = join(cwd, app);
  mkdirSync(join(cwd, '.agenttwin'), { recursive: true });
  mkdirSync(appDir, { recursive: true });
  mkdirSync(tmp);
  git(cwd, 'init', '-q', '-b', 'main');
  git(cwd, 'config', 'user.name', 't');
  git(cwd, 'config', 'user.email', 't@example.test');
  writeFileSync(join(appDir, 'app.js'), 'one\n');
  for (const [file, content] of Object.entries(files)) {
    mkdirSync(dirname(join(cwd, file)), { recursive: true });
    writeFileSync(join(cwd, file), typeof content === 'string' ? content : JSON.stringify(content));
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'base');
  const base = git(cwd, 'rev-parse', 'HEAD');
  git(cwd, 'update-ref', 'refs/remotes/origin/main', base);
  writeFileSync(join(appDir, 'app.js'), 'two\n');
  change(cwd);
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-qm', 'pull request');
  return { cwd, tmp, base, head: git(cwd, 'rev-parse', 'HEAD'), appDir };
}

/** A CLI whose answers are given per command. It keeps the CLI's rule that only a verified contract is judged. */
function fakeCli(repo, answers = {}) {
  const calls = [];
  const verified = new Set(answers.verified ? [answers.verified] : []);
  const text = cwd => existsSync(join(cwd, '.agenttwin/contract.json')) ? readFileSync(join(cwd, '.agenttwin/contract.json'), 'utf8') : undefined;
  const cli = async (args, cwd) => {
    calls.push({ args: args.join(' '), cwd });
    const reply = (json, code = 0) => ({ code, json, stderr: '' });
    if (args[0] === 'gate') {
      const ok = verified.has(text(cwd));
      const receipt = { id: 'r', path: '.agenttwin/receipts/r.json', hash: 'f'.repeat(64), signed: false };
      const gate = {
        schema: 'agenttwin/verify-gate-v1', base: repo.base, head: repo.head, repo: { commit: repo.head, dirty: false },
        contract: { path: '.agenttwin/contract.json', sha256: null, verified: ok }, faults: [], regressions: [], receipt,
        ...(ok
          ? { verdict: 'clean', pass: true, headline: 'Clean', episodes: [{ id: 'create-order', status: 'passed' }], checks: [{ episodeId: 'create-order', check: 'orders', expected: 1, observed: 1, passed: true }] }
          : { verdict: 'blocked', pass: false, headline: 'Blocked: no contract', namedCause: 'no contract', episodes: [], checks: [] }),
        ...(ok ? answers.gate : {}),
      };
      mkdirSync(join(cwd, '.agenttwin/receipts'), { recursive: true });
      writeFileSync(join(cwd, receipt.path), JSON.stringify({ schema: 'agenttwin/proof-receipt-v1', verdict: gate.verdict, agenttwinVersion: '0.3.50', ...(ok ? answers.receipt : {}) }));
      return reply(gate, ok ? answers.gateExit ?? 0 : 2);
    }
    if (args[0] === 'check-receipt') return reply({ result: answers.receiptCheck ?? 'valid' });
    if (args.includes('--batch')) return reply(answers.batch ?? { schema: 'agenttwin/contract-batch-v1', rows: [row()], gaps: [] }, 2);
    if (args.includes('--auto')) return answers.auto ? answers.auto(cwd, reply) : reply({ contractVerified: false, couldNotRun: 'Error: contract session unavailable' }, 2);
    const result = answers.verify?.(JSON.parse(text(cwd)));
    if (result) return reply({ contractVerified: false, gaps: [result] }, 2);
    verified.add(text(cwd));
    return reply({ contractVerified: true, gaps: [] });
  };
  return { cli, calls };
}
const authored = (repo, contract = contractFor(repo.base)) => (cwd, reply) => {
  mkdirSync(join(cwd, '.agenttwin'), { recursive: true });
  writeFileSync(join(cwd, '.agenttwin/contract.json'), JSON.stringify(contract));
  return reply({ contractVerified: true });
};
async function judge(repo, answers, options = {}) {
  const { cli, calls } = fakeCli(repo, answers);
  return { ...await runGate({ cwd: repo.cwd, tmp: repo.tmp, cli, ...options }), calls };
}

test('a verified committed contract is judged directly, with no onboarding', async () => {
  const contract = JSON.stringify(contractFor('0'.repeat(40)));
  const repo = repository({ files: { '.agenttwin/contract.json': contract } });
  const { gate, evidence, calls } = await judge(repo, { verified: contract });
  assert.equal(gate.verdict, 'clean');
  assert.equal(evidence.contract.origin, 'committed');
  assert.deepEqual(calls.map(call => call.args), ['gate --json', 'check-receipt .agenttwin/receipts/r.json --json']);
});

test('a stale committed contract is pinned and verified without touching its outcomes or asking an agent', async () => {
  const repo = repository({ files: { '.agenttwin/contract.json': contractFor('0'.repeat(40)) } });
  const seen = [];
  const { gate, evidence, calls } = await judge(repo, { verify: contract => { seen.push(contract); } });
  assert.equal(gate.verdict, 'clean');
  assert.equal(evidence.contract.origin, 'committed-verified-in-ci');
  assert.deepEqual(seen, [contractFor(repo.head)]);
  assert.ok(!calls.some(call => call.args.includes('--auto')));
});

test('a committed contract that does not hold stays blocked and is put back as it was', async () => {
  const repo = repository({ files: { '.agenttwin/contract.json': contractFor('0'.repeat(40)) } });
  const before = readFileSync(join(repo.cwd, '.agenttwin/contract.json'), 'utf8');
  const { gate } = await judge(repo, { verify: () => ({
    cause: 'episode create-order blocked',
    detail: 'Error: declared expectation contradicted by the clean baseline: request-key "input.reference" expects 1 new, the clean run produced 0. The declared count is not recalibrated; recorded calls: [{"detail":"secret"}]',
    fix: { apply: { kind: 'merge-episode', episode: 'create-order', patch: { outcome: { count: 0 } } } },
  }) });
  assert.equal(gate.verdict, 'blocked');
  assert.match(gate.namedCause, /POST \/orders should leave 1 matching record in postgres orders and left 0/);
  assert.doesNotMatch(gate.namedCause, /secret/);
  assert.equal(readFileSync(join(repo.cwd, '.agenttwin/contract.json'), 'utf8'), before);
});

test('editing the expected outcome in the pull request does not pass through CI verification', async () => {
  const repo = repository({
    files: { '.agenttwin/contract.json': contractFor('0'.repeat(40)) },
    change: cwd => writeFileSync(join(cwd, '.agenttwin/contract.json'), JSON.stringify(contractFor('0'.repeat(40), [episode({ outcome: { ...episode().outcome, count: 2 } })]))),
  });
  const { gate, evidence } = await judge(repo);
  assert.equal(gate.verdict, 'could-not-verify');
  assert.match(gate.namedCause, /changes what counts as correct \(episodes\.create-order\.outcome\.count changed \(1 → 2\)\)/);
  assert.equal(evidence.gateVerdict, 'clean');
});

test('editing the input or entry point an outcome is checked with is refused like editing the outcome', async () => {
  const checked = episode({ input: { reference: 'A', amount: 1250 } });
  const reordered = {
    outcome: Object.fromEntries(Object.entries(checked.outcome).reverse()),
    input: { amount: 1250, reference: 'A' },
    entry: { path: '/orders', method: 'POST', kind: 'http' },
    faults: ['error'],
    id: 'create-order',
  };
  assert.deepEqual(expectationChanges(contractFor('a', [checked]), contractFor('a', [reordered])), []);
  assert.deepEqual(expectationChanges(contractFor('a', [checked]), contractFor('a', [episode({ input: { reference: 'A', amount: 500 } })])), ['episodes.create-order.input.amount changed (1250 → 500)']);
  assert.deepEqual(expectationChanges(contractFor('a', [checked]), contractFor('a', [episode({ input: { reference: 'A', amount: 1250 }, entry: { kind: 'http', method: 'POST', path: '/v2/orders' } })])), ['episodes.create-order.entry.path changed ("/orders" → "/v2/orders")']);

  const repo = repository({
    files: { '.agenttwin/contract.json': contractFor('0'.repeat(40), [checked]) },
    change: cwd => writeFileSync(join(cwd, '.agenttwin/contract.json'), JSON.stringify(contractFor('0'.repeat(40), [episode({ input: { reference: 'A', amount: 500 } })]))),
  });
  const { gate, evidence } = await judge(repo);
  assert.equal(gate.verdict, 'could-not-verify');
  assert.match(gate.namedCause, /changes what counts as correct \(episodes\.create-order\.input\.amount changed \(1250 → 500\)\)/);
  assert.deepEqual([evidence.contract.origin, evidence.contract.changedInPullRequest, evidence.gateVerdict], ['committed-verified-in-ci', ['episodes.create-order.input.amount changed (1250 → 500)'], 'clean']);
});

test('every contract field except what legitimately moves is a change, and an added episode is not', () => {
  const base = {
    ...contractFor('a'.repeat(40)),
    setup: { runtime: { node: '22', packageManager: 'npm' }, install: [], build: ['npm run build'], budgetSeconds: 30, cacheKey: [] },
    env: {},
    ports: [{ id: 'acme', kind: 'http', fidelity: 'generic', twin: { source: 'generic', hosts: ['acme.test'] } }],
    boot: { once: true, command: 'node app.mjs', port: 3000, health: { path: '/health', expect: 200 }, readyTimeoutSeconds: 10 },
  };
  const copy = () => JSON.parse(JSON.stringify(base));
  const reordered = copy();
  reordered.repo.commit = 'b'.repeat(40);
  reordered.verification = { verifiedAt: 'later', digest: 'x', results: 'y', source: 'z' };
  reordered.gaps = [{ id: 'g', field: 'boot', reason: 'r', question: 'q', fix: 'f' }];
  reordered.gapResolution = { byCode: [], byAgent: [], codeOnly: true };
  reordered.episodes = [episode({ faults: ['error'] })];
  assert.deepEqual(expectationChanges(base, reordered), []);

  const boot = copy(); boot.boot.command = 'node correct.mjs';
  assert.deepEqual(expectationChanges(base, boot), ['boot.command changed ("node app.mjs" → "node correct.mjs")']);
  const appDir = copy(); appDir.repo.app = 'good';
  assert.deepEqual(expectationChanges(base, appDir), ['repo.app changed ("." → "good")']);
  const env = copy(); env.env.NODE_ENV = { from: 'literal', value: 'test' };
  assert.deepEqual(expectationChanges(base, env), ['env.NODE_ENV added ({"from":"literal","value":"test"})']);
  const setup = copy(); setup.setup.build = ['true'];
  assert.deepEqual(expectationChanges(base, setup), ['setup.build[0] changed ("npm run build" → "true")']);
  const hosts = copy(); hosts.ports[0].twin.hosts = ['acme.test', 'other.test'];
  assert.deepEqual(expectationChanges(base, hosts), ['ports.acme.twin.hosts[1] added ("other.test")']);
  const handling = copy(); handling.episodes[0].faultHandling = { source: 'handler', rejectionStatuses: [400] };
  assert.deepEqual(expectationChanges(base, handling), ['episodes.create-order.faultHandling added ({"source":"handler","rejectionStatuses":[400]})']);
  const added = copy(); added.episodes.push(episode({ id: 'second-order' }));
  assert.deepEqual(expectationChanges(base, added), []);
});

test('changing boot.command is refused as changing what counts as correct', async () => {
  const withBoot = (command, count) => ({
    ...contractFor('0'.repeat(40), [episode({ outcome: { ...episode().outcome, count } })]),
    boot: { once: true, command, port: 3000, readyTimeoutSeconds: 10 },
  });
  const repo = repository({
    files: { '.agenttwin/contract.json': withBoot('node app.mjs', 1) },
    change: cwd => writeFileSync(join(cwd, '.agenttwin/contract.json'), JSON.stringify(withBoot('node correct.mjs', 1))),
  });
  const { gate, evidence } = await judge(repo);
  assert.equal(gate.verdict, 'could-not-verify');
  assert.match(gate.namedCause, /boot\.command changed \("node app\.mjs" → "node correct\.mjs"\)/);
  assert.deepEqual(evidence.contract.changedInPullRequest, ['boot.command changed ("node app.mjs" → "node correct.mjs")']);
});

test('a base branch that moved ahead is not mistaken for a change the pull request made', async () => {
  const repo = repository({ files: { '.agenttwin/contract.json': contractFor('0'.repeat(40)) } });
  const head = repo.head;
  // On another branch the base moves ahead after the fork, adding an expected outcome the pull request never saw.
  git(repo.cwd, 'switch', '-q', '-c', 'advance');
  writeFileSync(join(repo.cwd, '.agenttwin/contract.json'), JSON.stringify(contractFor('0'.repeat(40), [episode(), episode({ id: 'second-order' })])));
  git(repo.cwd, 'add', '-A');
  git(repo.cwd, 'commit', '-qm', 'base moves ahead');
  repo.base = git(repo.cwd, 'rev-parse', 'HEAD');
  git(repo.cwd, 'switch', '-q', '--detach', head);
  const { gate, evidence } = await judge(repo);
  assert.equal(gate.verdict, 'clean');
  assert.equal(evidence.contract.origin, 'committed-verified-in-ci');
  assert.deepEqual(evidence.contract.changedInPullRequest, []);
});

test('deleting the contract is blocked, not onboarded again', async () => {
  const repo = repository({ files: { '.agenttwin/contract.json': contractFor('0'.repeat(40)) }, change: cwd => rmSync(join(cwd, '.agenttwin/contract.json')) });
  const { gate, evidence, calls } = await judge(repo, { auto: () => assert.fail('an agent must not replace a deleted contract') });
  assert.equal(gate.verdict, 'blocked');
  assert.notEqual(gate.verdict, 'not-set-up');
  assert.equal(gate.pass, false);
  assert.equal(evidence.conclusion, 'action_required');
  assert.equal(evidence.commit.baseTip, repo.base);
  assert.match(gate.namedCause, /deletes \.agenttwin\/contract\.json/);
  assert.equal(calls.length, 2);
});

test('with no contract and no agent the not-set-up preview names the workflow and why', async () => {
  const { gate, evidence } = await judge(repository());
  assert.equal(gate.verdict, 'not-set-up');
  assert.equal(gate.pass, false);
  assert.equal(gate.receipt, null);
  assert.equal(evidence.conclusion, 'neutral');
  assert.equal(evidence.preview.verdict, 'blocked');
  assert.equal(evidence.preview.cause.split(';')[0], 'no independent expected outcome is declared for POST /orders');
  assert.match(evidence.preview.cause, /no coding agent is signed in on this runner/);
  assert.ok(evidence.nextSteps.length > 0);
  const limited = await judge(repository(), { auto: (_cwd, reply) => reply({ contractVerified: false, couldNotRun: 'Error: contract session usage-limited' }, 2) });
  assert.equal(limited.gate.verdict, 'not-set-up');
  assert.match(limited.evidence.preview.cause, /has reached its usage limit/);
});

test('an agent writes the contract on the base commit as a not-set-up preview, and the worktree is removed', async () => {
  const repo = repository();
  let where;
  const { gate, evidence } = await judge(repo, { auto: (cwd, reply) => {
    where = cwd;
    assert.equal(git(cwd, 'rev-parse', 'HEAD'), repo.base);
    assert.equal(readFileSync(join(cwd, 'app.js'), 'utf8'), 'one\n');
    return authored(repo)(cwd, reply);
  } });
  assert.equal(gate.verdict, 'not-set-up');
  assert.equal(gate.pass, false);
  assert.equal(evidence.preview.verdict, 'clean');
  assert.equal(evidence.conclusion, 'neutral');
  assert.equal(gate.receipt, null);
  assert.deepEqual([evidence.contract.origin, evidence.contract.expectationsDeclaredAt], ['auto-agent-on-base', repo.base]);
  assert.equal(existsSync(where), false);
  assert.equal(git(repo.cwd, 'worktree', 'list').split('\n').length, 1);
});

test('an outcome the pull request does not meet is a not-set-up preview failure and leaves no contract behind', async () => {
  const repo = repository();
  const { gate, evidence } = await judge(repo, { auto: authored(repo), verify: () => ({
    cause: 'episode create-order blocked', detail: 'Error: baseline or observation missing: {"actual":0,"before":0,"observed":false,"status":201,"fired":false}; recorded calls: []',
  }) });
  assert.equal(gate.verdict, 'not-set-up');
  assert.equal(gate.pass, false);
  assert.match(evidence.preview.cause, /^the outcome declared and met on base \w{12} is not met by this pull request: POST \/orders answered HTTP 201 but nothing was written/);
  assert.deepEqual([evidence.contract.origin, evidence.contract.verified, evidence.contract.met], ['auto-agent-on-base', false, false]);
  assert.deepEqual([evidence.contract.expectations[0].count, evidence.receipt], [1, null]);
  const md = gateMarkdown(gate, 1, evidence);
  assert.match(md, /1 of 1 discovered workflows · the declared outcome was not met/);
  assert.match(md, /Preview \(not a pass/);
  assert.match(md, /No proof receipt was issued/);
  assert.doesNotMatch(md, /records only that the gate was blocked|Proof receipt:/);
  assert.equal(existsSync(join(repo.cwd, '.agenttwin/contract.json')), false);
});

test('an agent contract with an assumed count is refused in the not-set-up preview', async () => {
  const repo = repository();
  const { expectationSource, ...assumed } = episode().outcome;
  const { gate, evidence } = await judge(repo, { auto: authored(repo, contractFor(repo.base, [episode({ outcome: assumed })])) });
  assert.equal(gate.verdict, 'not-set-up');
  assert.equal(evidence.conclusion, 'neutral');
  assert.match(evidence.preview.cause, /declares no independent source for the expected count of create-order/);
});

test('without a separate base commit no agent is asked', async () => {
  const repo = repository();
  repo.base = repo.head;
  const first = await judge(repo, { auto: () => assert.fail('must not run') });
  assert.equal(first.gate.verdict, 'not-set-up');
  assert.match(first.evidence.preview.cause, /no separate base commit/);
  repo.base = null;
  const second = await judge(repo, { auto: () => assert.fail('must not run') });
  assert.equal(second.gate.verdict, 'not-set-up');
  assert.match(second.evidence.preview.cause, /fetch-depth: 0/);
});

test('committed oracles are used first as a not-set-up preview, and when they are not met no agent may declare something else', async () => {
  const repo = repository();
  const batch = { schema: 'agenttwin/contract-batch-v1', rows: [row({ gaps: [] })], gaps: [], apply: { kind: 'write-json', file: '.agenttwin/contract.json', value: contractFor(repo.head) } };
  const passed = await judge(repo, { batch, auto: () => assert.fail('must not run') });
  assert.equal(passed.gate.verdict, 'not-set-up');
  assert.equal(passed.evidence.preview.verdict, 'clean');
  assert.equal(passed.evidence.contract.origin, 'auto-committed-oracles');
  assert.equal(passed.gate.pass, false);
  rmSync(join(repo.cwd, '.agenttwin/contract.json'));
  const unmet = await judge(repo, { batch, auto: () => assert.fail('must not run'), verify: () => ({ cause: 'left 2' }) });
  assert.equal(unmet.gate.verdict, 'not-set-up');
  assert.equal(unmet.evidence.preview.verdict, 'blocked');
  assert.match(unmet.evidence.preview.cause, /batch\.json are not met: left 2/);
  assert.equal(unmet.evidence.conclusion, 'neutral');
});

test('a generated contract preview does not pass a change it does not exercise', async () => {
  const refund = row({ id: 'route:app.js#route:post:/refunds@20', proposal: { entry: { method: 'POST', path: '/refunds' } } });
  const repo = repository();
  const batch = rows => ({ schema: 'agenttwin/contract-batch-v1', rows, gaps: [] });
  const missed = await judge(repo, { auto: authored(repo), batch: batch([row(), refund]) });
  assert.equal(missed.gate.verdict, 'not-set-up');
  assert.equal(missed.evidence.preview.verdict, 'could-not-verify');
  assert.match(missed.evidence.preview.cause, /changes POST \/refunds, which the generated contract does not exercise/);
  assert.match(missed.gate.namedCause, /changes POST \/refunds, which the generated contract does not exercise/);
  assert.match(gateMarkdown(missed.gate, 1, missed.evidence), /Not checked: `POST \/refunds`/);

  const untraced = repository({ change: cwd => { git(cwd, 'checkout', '-q', 'app.js'); writeFileSync(join(cwd, 'pricing.js'), 'x'); } });
  const elsewhere = { ...refund, id: 'route:refunds.js#route:post:/refunds@2', calls: [] };
  const omitted = await judge(untraced, { auto: authored(untraced), batch: batch([row(), elsewhere]) });
  assert.equal(omitted.gate.verdict, 'not-set-up');
  assert.match(omitted.evidence.preview.cause, /pricing\.js changed but could not be traced/);
  rmSync(join(untraced.cwd, '.agenttwin/contract.json'));
  const none = await judge(untraced, { auto: authored(untraced), batch: batch([]) });
  assert.equal(none.gate.verdict, 'not-set-up');
  assert.match(none.evidence.preview.cause, /no workflow was discovered to compare against/);
});

test('a clean verdict is refused when anything behind it is missing', async () => {
  const contract = JSON.stringify(contractFor('0'.repeat(40)));
  const { expectationSource, ...assumedOutcome } = episode().outcome;
  const assumed = JSON.stringify(contractFor('0'.repeat(40), [episode({ outcome: assumedOutcome })]));
  const cases = [
    [{ gateExit: 2 }, /exited 2/],
    [{ gate: { head: 'e'.repeat(40) } }, /checked-out code is/],
    [{ gate: { checks: [] } }, /no outcome was checked/],
    [{ gate: { checks: [{ check: 'orders', passed: false }] } }, /failed check/],
    [{ gate: { episodes: [{ id: 'create-order', status: 'incomplete' }] } }, /finished incomplete/],
    [{ gate: { receipt: null } }, /did not write a proof receipt/],
    [{ receipt: { verdict: 'blocked' } }, /receipt records blocked/],
    [{ receiptCheck: 'tampered' }, /did not check out/],
    [{ verified: assumed }, /no independent source is declared for the expected count of create-order/],
  ];
  for (const [answers, cause] of cases) {
    const text = answers.verified ?? contract;
    const repo = repository({ files: { '.agenttwin/contract.json': text } });
    const { gate, evidence } = await judge(repo, { verified: text, ...answers });
    assert.equal(gate.verdict, 'could-not-verify', String(cause));
    assert.match(gate.namedCause, cause);
    assert.deepEqual([evidence.pass, evidence.conclusion, evidence.receipt, gate.receipt], [false, 'action_required', null, null]);
  }
});

test('a checkout without the pull request head cannot pass for it; GitHub\'s merge commit can', async () => {
  const contract = JSON.stringify(contractFor('0'.repeat(40)));
  const repo = repository({ files: { '.agenttwin/contract.json': contract } });
  const wrong = await judge(repo, { verified: contract }, { context: { pullRequest: { number: 4, head: 'd'.repeat(40) } } });
  assert.equal(wrong.gate.verdict, 'could-not-verify');
  assert.match(wrong.gate.namedCause, /does not contain the pull request head/);

  git(repo.cwd, 'checkout', '-q', 'main~1');
  git(repo.cwd, 'commit', '-q', '--allow-empty', '-m', 'elsewhere on main');
  git(repo.cwd, 'merge', '-q', '--no-ff', '-m', 'merge', repo.head);
  assert.equal(checkoutInfo(repo.cwd, repo.head).containsPullRequestHead, true);
});

test('a CLI without the gate, or with no result, is blocked with that cause', async () => {
  const repo = repository();
  const run = answer => runGate({ cwd: repo.cwd, tmp: repo.tmp, cli: async () => answer });
  const old = await run({ code: 3, json: { code: 3, error: 'invalid_input', message: 'Unknown command: gate' }, stderr: '' });
  assert.equal(old.gate.verdict, 'blocked');
  assert.match(old.gate.namedCause, /has no verify gate; set the action input version to 0\.3\.50 or later, or to source/);
  const none = await run({ code: 1, json: undefined, stderr: 'npm error 404 Not Found' });
  assert.match(none.gate.namedCause, /did not return a gate result \(exit 1\): npm error 404 Not Found/);
  assert.equal(none.evidence.receipt, null);
});

test('onboard: off still reports not-set-up without automatic setup', async () => {
  const { gate, evidence, calls } = await judge(repository(), {}, { onboard: 'off' });
  assert.equal(gate.verdict, 'not-set-up');
  assert.equal(gate.pass, false);
  assert.equal(gate.receipt, null);
  assert.equal(evidence.conclusion, 'neutral');
  assert.equal(evidence.preview, null);
  assert.match(gate.namedCause, /automatic setup is off/);
  assert.equal(calls.filter(call => call.args.startsWith('contract')).length, 0);
});

test('a contract is never written through a link the repository supplies', async () => {
  const outside = join(root, 'outside');
  mkdirSync(outside);
  const repo = repository({ change: cwd => { rmSync(join(cwd, '.agenttwin'), { recursive: true, force: true }); symlinkSync(outside, join(cwd, '.agenttwin')); } });
  const { gate, evidence } = await judge(repo, { auto: authored(repo) });
  assert.equal(gate.verdict, 'not-set-up');
  assert.equal(gate.pass, false);
  assert.match(evidence.preview.cause, /symbolic link/);
  assert.match(gate.namedCause, /symbolic link/);
  assert.equal(existsSync(join(outside, 'contract.json')), false);
});

test('the bundle holds the evidence and the files a replay needs', async () => {
  const contract = JSON.stringify(contractFor('0'.repeat(40)));
  const repo = repository({ files: { '.agenttwin/contract.json': contract, '.agenttwin/contract-results.json': '{}' } });
  const result = await judge(repo, { verified: contract }, { context: { repository: 'acme/orders', pullRequest: { number: 7, head: repo.head } } });
  writeBundle(repo.cwd, repo.tmp, result);
  const bundle = join(repo.tmp, 'agenttwin-evidence');
  const evidence = JSON.parse(readFileSync(join(bundle, 'evidence.json'), 'utf8'));
  assert.deepEqual([evidence.schema, evidence.repository, evidence.pullRequest.number, evidence.commit.tested], ['agenttwin/gate-evidence-v1', 'acme/orders', 7, repo.head]);
  assert.deepEqual([evidence.receipt.signature, evidence.receipt.signerVerified], ['none', false]);
  for (const file of ['contract.json', 'contract-results.json', 'receipts/r.json']) assert.ok(existsSync(join(bundle, '.agenttwin', file)), file);
  const link = proofLink(evidence);
  assert.deepEqual(JSON.parse(inflateRawSync(Buffer.from(link.split('#receipt=')[1], 'base64url')).toString()), { receipt: evidence.receipt.document, source: 'acme/orders#7' });
  assert.equal(proofLink({ ...evidence, commit: { ...evidence.commit, trackedFilesModified: true } }), undefined);
  assert.equal(proofLink({ ...evidence, receipt: { ...evidence.receipt, recordsCause: false } }), undefined);
  assert.equal(proofLink({ ...evidence, receipt: null }), undefined);
  assert.doesNotMatch(gateMarkdown(result.gate, 0, evidence), /agenttwin\.si\/proof/);
  const md = gateMarkdown(result.gate, 0, evidence, link);
  assert.match(md, /send to a customer\]\(https:\/\/agenttwin\.si\/proof\/#receipt=/);
  assert.match(md, /acme\/orders #7/);
  assert.match(md, new RegExp(repo.head.slice(0, 12)));
  assert.match(md, /1\/1 episodes passed · 1\/1 checks passed/);
  assert.match(md, /`POST \/orders`: 1 new in `postgres orders`/);
});

test('a base branch with no contract is not-set-up: neutral, green, no pass or proof receipt', async () => {
  const repo = repository();
  const { gate, evidence } = await judge(repo, {});
  assert.equal(gate.verdict, 'not-set-up');
  assert.equal(gate.pass, false);
  assert.equal(gate.receipt, null);
  assert.equal(evidence.verdict, 'not-set-up');
  assert.equal(evidence.conclusion, 'neutral');
  assert.equal(evidence.pass, false);
  assert.equal(evidence.receipt, null);
  assert.match(gate.headline, /NOT tested against agreed outcomes/);
  assert.match(gate.namedCause, /no contract is merged on the base branch/);
  assert.match(gate.headline, /commit \.agenttwin\/contract\.json/);
  assert.ok(evidence.nextSteps.length > 0);
  assert.equal(proofLink(evidence), undefined);
  const o = gateOutcome(gate);
  assert.deepEqual({ state: o.state, conclusion: o.conclusion, pass: o.pass, fail: o.fail }, { state: 'not-set-up', conclusion: 'neutral', pass: false, fail: false });
  const md = gateMarkdown(gate, 1, evidence);
  assert.match(md, /NOT tested against agreed outcomes/);
  assert.match(md, /no contract is merged on the base branch/);
  assert.match(md, /No proof receipt/);
  assert.doesNotMatch(md, /Proof receipt:/);
  const body = gateCheckRunBody(gate, o, md, repo.head);
  assert.equal(body.conclusion, 'neutral');
  assert.match(body.output.title, /NOT tested against agreed outcomes/);
  assert.match(body.output.title, /no contract is merged/);
});

test('automatic setup that verifies a clean contract stays not-set-up with a neutral preview and contract artifact', async () => {
  const repo = repository();
  const { gate, evidence } = await judge(repo, { auto: authored(repo) });
  assert.equal(gate.verdict, 'not-set-up');
  assert.equal(gate.pass, false);
  assert.equal(gate.receipt, null);
  assert.equal(evidence.verdict, 'not-set-up');
  assert.equal(evidence.conclusion, 'neutral');
  assert.equal(evidence.pass, false);
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.gateVerdict, 'clean');
  assert.equal(evidence.preview.verdict, 'clean');
  assert.equal(evidence.preview.contractVerified, true);
  assert.deepEqual([evidence.contract.origin, evidence.contract.met], ['auto-agent-on-base', null]);
  assert.match(gate.headline, /NOT tested against agreed outcomes/);
  assert.match(gate.headline, /agenttwin-evidence/);
  assert.match(gate.headline, /commit/);
  const md = gateMarkdown(gate, 1, evidence);
  assert.match(md, /Preview/);
  assert.match(md, /contract verified/i);
  assert.doesNotMatch(md, /Proof receipt:/);
  writeBundle(repo.cwd, repo.tmp, { gate, evidence });
  const bundle = join(repo.tmp, 'agenttwin-evidence');
  assert.ok(existsSync(join(bundle, '.agenttwin/contract.json')), 'generated contract is offered to commit');
  assert.equal(existsSync(join(bundle, '.agenttwin/receipts/r.json')), false, 'no receipt copied');
  const body = gateCheckRunBody(gate, gateOutcome(gate), md, repo.head);
  assert.equal(body.conclusion, 'neutral');
});

test('automatic setup failures and failing previews are shown on a not-set-up neutral check', async () => {
  const rejected = repository();
  const failedSetup = await judge(rejected, {
    auto: authored(rejected),
    verify: () => ({
      cause: 'episode create-order blocked',
      detail: 'Error: baseline or observation missing: {"actual":0,"before":0,"observed":false,"status":201,"fired":false}; recorded calls: []',
    }),
  });
  assert.equal(failedSetup.gate.verdict, 'not-set-up');
  assert.match(failedSetup.gate.namedCause, /no contract is merged on the base branch/);
  assert.match(failedSetup.evidence.preview.cause, /not met by this pull request/);
  assert.match(failedSetup.evidence.preview.cause, /POST \/orders answered HTTP 201 but nothing was written/);
  assert.deepEqual([failedSetup.evidence.conclusion, failedSetup.evidence.pass, failedSetup.evidence.receipt], ['neutral', false, null]);
  const md = gateMarkdown(failedSetup.gate, 1, failedSetup.evidence);
  assert.match(md, /Preview/);
  assert.match(md, /declared outcome was not met|not met by this pull request/);
  assert.match(md, /❌/);
  assert.doesNotMatch(md, /Proof receipt:/);

  const failing = repository();
  const stillFailing = await judge(failing, {
    auto: authored(failing),
    gate: {
      verdict: 'still-failing', pass: false, headline: 'Still failing: POST /orders left 2', namedCause: 'POST /orders left 2',
      episodes: [{ id: 'create-order', status: 'findings', findings: 1 }],
      checks: [{ episodeId: 'create-order', check: 'orders', expected: 1, observed: 2, passed: false }],
    },
  });
  assert.equal(stillFailing.gate.verdict, 'not-set-up');
  assert.equal(stillFailing.evidence.preview.verdict, 'still-failing');
  assert.match(stillFailing.gate.namedCause, /preview still-failing: POST \/orders left 2/);
  const md2 = gateMarkdown(stillFailing.gate, 1, stillFailing.evidence);
  assert.match(md2, /Preview result: `still-failing`/);
  assert.match(md2, /POST \/orders left 2/);
  assert.match(md2, /orders.*expected 1, observed 2/);
});

test('a pull request adding the first contract stays not-set-up and shows whether the contract verified', async () => {
  const verified = repository({ change: cwd => writeFileSync(join(cwd, '.agenttwin/contract.json'), JSON.stringify(contractFor('0'.repeat(40)))) });
  const good = await judge(verified);
  assert.equal(good.gate.verdict, 'not-set-up');
  assert.equal(good.gate.pass, false);
  assert.equal(good.evidence.conclusion, 'neutral');
  assert.equal(good.evidence.preview.verdict, 'clean');
  assert.equal(good.evidence.preview.contractVerified, true);
  assert.equal(good.evidence.contract.origin, 'committed-verified-in-ci');
  assert.match(good.gate.headline, /first contract/i);
  assert.match(good.gate.headline, /verified/i);
  assert.match(good.gate.headline, /merge/);
  const goodMd = gateMarkdown(good.gate, 1, good.evidence);
  assert.match(goodMd, /contract verified/i);
  assert.doesNotMatch(goodMd, /Proof receipt:/);

  const unverified = repository({ change: cwd => writeFileSync(join(cwd, '.agenttwin/contract.json'), JSON.stringify(contractFor('0'.repeat(40)))) });
  const bad = await judge(unverified, { verify: () => ({ cause: 'episode create-order blocked' }) });
  assert.equal(bad.gate.verdict, 'not-set-up');
  assert.equal(bad.evidence.conclusion, 'neutral');
  assert.equal(bad.evidence.preview.verdict, 'blocked');
  assert.equal(bad.evidence.preview.contractVerified, false);
  assert.match(bad.gate.headline, /did not verify/i);
  assert.match(bad.gate.headline, /fix/i);
  assert.match(bad.gate.namedCause, /could not be verified|episode create-order blocked/);
  assert.equal(bad.evidence.contract.verified, false);
  assert.doesNotMatch(gateMarkdown(bad.gate, 1, bad.evidence), /Proof receipt:/);
});

test('an old fork from before setup was merged is blocked and told to update its branch', async () => {
  const repo = repository();
  git(repo.cwd, 'checkout', '-q', '--detach', repo.base);
  mkdirSync(join(repo.cwd, '.agenttwin'), { recursive: true });
  writeFileSync(join(repo.cwd, '.agenttwin/contract.json'), JSON.stringify(contractFor('0'.repeat(40))));
  git(repo.cwd, 'add', '-A');
  git(repo.cwd, 'commit', '-qm', 'merge contract');
  const tip = git(repo.cwd, 'rev-parse', 'HEAD');
  git(repo.cwd, 'update-ref', 'refs/remotes/origin/main', tip);
  git(repo.cwd, 'checkout', '-q', '--detach', repo.head);
  repo.base = tip;
  const { gate, evidence, calls } = await judge(repo, { auto: () => assert.fail('an old fork must not onboard') });
  assert.equal(gate.verdict, 'blocked');
  assert.equal(gate.pass, false);
  assert.notEqual(gate.verdict, 'not-set-up');
  assert.match(gate.namedCause, /update your branch/i);
  assert.match(gate.namedCause, /contract\.json|older base/);
  assert.match(evidence.nextSteps.join(' '), /update your branch|merge or rebase/i);
  assert.deepEqual([gateOutcome(gate).conclusion, gateOutcome(gate).fail], ['action_required', true]);
  assert.equal(calls.filter(call => call.args.includes('--auto')).length, 0);
});

test('an old fork checked out as GitHub\'s synthetic merge commit is still blocked until it updates its branch', async () => {
  const repo = repository();
  const oldHead = repo.head;
  git(repo.cwd, 'checkout', '-q', '--detach', repo.base);
  mkdirSync(join(repo.cwd, '.agenttwin'), { recursive: true });
  writeFileSync(join(repo.cwd, '.agenttwin/contract.json'), JSON.stringify(contractFor('0'.repeat(40))));
  git(repo.cwd, 'add', '-A');
  git(repo.cwd, 'commit', '-qm', 'merge contract on base');
  const tip = git(repo.cwd, 'rev-parse', 'HEAD');
  git(repo.cwd, 'update-ref', 'refs/remotes/origin/main', tip);
  // GitHub's default pull_request checkout is a merge commit that merges the old head into the new base tip.
  git(repo.cwd, 'merge', '-q', '--no-ff', '-m', 'merge pull request into base', oldHead);
  const mergeHead = git(repo.cwd, 'rev-parse', 'HEAD');
  repo.base = tip;
  repo.head = mergeHead;
  assert.equal(checkoutInfo(repo.cwd, oldHead).containsPullRequestHead, true);
  const { gate, evidence, calls } = await judge(repo, { auto: () => assert.fail('an old fork must not onboard') }, { context: { pullRequest: { number: 1, head: oldHead } } });
  assert.equal(git(repo.cwd, 'rev-parse', 'HEAD'), mergeHead);
  assert.equal(gate.verdict, 'blocked');
  assert.notEqual(gate.verdict, 'not-set-up');
  assert.match(gate.namedCause, /update your branch/i);
  assert.match(evidence.nextSteps.join(' '), /merge or rebase/);
  assert.equal(calls.filter(call => call.args.includes('--auto')).length, 0);
});

test('an old fork cannot bypass setup by adding its own contract', async () => {
  const repo = repository();
  const contract = JSON.stringify(contractFor('0'.repeat(40)));
  mkdirSync(join(repo.cwd, '.agenttwin'), { recursive: true });
  writeFileSync(join(repo.cwd, '.agenttwin/contract.json'), contract);
  git(repo.cwd, 'add', '-A');
  git(repo.cwd, 'commit', '-qm', 'old branch adds contract');
  const oldHead = git(repo.cwd, 'rev-parse', 'HEAD');
  git(repo.cwd, 'checkout', '-q', '--detach', repo.base);
  mkdirSync(join(repo.cwd, '.agenttwin'), { recursive: true });
  writeFileSync(join(repo.cwd, '.agenttwin/contract.json'), JSON.stringify(contractFor('0'.repeat(40))));
  git(repo.cwd, 'add', '-A');
  git(repo.cwd, 'commit', '-qm', 'merge contract on base');
  const tip = git(repo.cwd, 'rev-parse', 'HEAD');
  git(repo.cwd, 'update-ref', 'refs/remotes/origin/main', tip);
  git(repo.cwd, 'checkout', '-q', '--detach', oldHead);
  repo.base = tip;
  repo.head = oldHead;
  const { gate, evidence } = await judge(repo, { verified: contract, auto: () => assert.fail('an old fork must not onboard') });
  assert.equal(gate.verdict, 'blocked');
  assert.notEqual(gate.verdict, 'not-set-up');
  assert.match(gate.namedCause, /update your branch/i);
  assert.equal(gate.receipt, null);
  assert.equal(evidence.receipt, null);
  assert.equal(gateOutcome(gate).conclusion, 'action_required');
});

test('an unreadable or unresolvable base fails closed and is never not-set-up', async () => {
  const repo = repository();
  git(repo.cwd, 'checkout', '-q', '--detach', repo.base);
  mkdirSync(join(repo.cwd, '.agenttwin'), { recursive: true });
  writeFileSync(join(repo.cwd, '.agenttwin/contract.json'), '{not json');
  git(repo.cwd, 'add', '-A');
  git(repo.cwd, 'commit', '-qm', 'unreadable contract on base');
  const tip = git(repo.cwd, 'rev-parse', 'HEAD');
  git(repo.cwd, 'update-ref', 'refs/remotes/origin/main', tip);
  git(repo.cwd, 'checkout', '-q', '--detach', repo.head);
  repo.base = tip;
  const unreadable = await judge(repo, { auto: () => assert.fail('an unreadable base must not onboard') });
  assert.equal(unreadable.gate.verdict, 'could-not-verify');
  assert.notEqual(unreadable.gate.verdict, 'not-set-up');
  assert.equal(unreadable.gate.pass, false);
  assert.equal(unreadable.evidence.conclusion, 'action_required');
  assert.equal(gateOutcome(unreadable.gate).fail, true);
  assert.match(unreadable.gate.namedCause, /base branch tip|not valid JSON|could not be read/i);
  assert.doesNotMatch(unreadable.gate.headline, /NOT tested against agreed outcomes/);

  const other = repository();
  const unresolved = await judge(other, { auto: () => assert.fail('an unresolvable base must not onboard') }, { base: 'origin/does-not-exist' });
  assert.equal(unresolved.gate.verdict, 'could-not-verify');
  assert.notEqual(unresolved.gate.verdict, 'not-set-up');
  assert.equal(unresolved.evidence.conclusion, 'action_required');
  assert.match(unresolved.gate.namedCause, /origin\/does-not-exist|could not be resolved/);
});

test('a contract in an app subfolder is read from the base branch tip', async () => {
  const contract = JSON.stringify(contractFor('0'.repeat(40)));
  const repo = repository({ app: 'apps/web', files: { 'apps/web/.agenttwin/contract.json': contract } });
  const { gate, evidence } = await judge(repo, { verified: contract }, { cwd: repo.appDir });
  assert.equal(gate.verdict, 'clean');
  assert.equal(gate.pass, true);
  assert.equal(evidence.contract.origin, 'committed');
  assert.equal(evidence.conclusion, 'success');

  const empty = repository({ app: 'apps/web' });
  const notSet = await judge(empty, {}, { cwd: empty.appDir });
  assert.equal(notSet.gate.verdict, 'not-set-up');
  assert.equal(notSet.evidence.conclusion, 'neutral');
  assert.match(notSet.gate.namedCause, /no contract is merged on the base branch/);
});

test('the CLI runner reads JSON after npm noise and reports a missing binary', async () => {
  const node = cliRunner([process.execPath, '-e']);
  assert.deepEqual((await node(['console.log("npm notice\\n" + JSON.stringify({ ok: 1 })); process.exitCode = 2'], root)), { code: 2, json: { ok: 1 }, stderr: '' });
  assert.equal((await cliRunner([join(root, 'missing')])([], root)).code, 127);
  assert.deepEqual(cliCommand({ AT_VERSION: '0.3.50; rm -rf /' }), ['npx', '--yes', 'agenttwin@0.3.50; rm -rf /']);
});
