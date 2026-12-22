#!/usr/bin/env node
/**
 * Pull requests against a small orders API, judged by the real action.yml and the real CLI from this checkout.
 * Local only: the repository is a temp folder and GitHub's check-run API is a server in this process.
 * The coding agent is scripted (fixture/scripted-agent.mjs); everything it declares is then run for real.
 *
 *   npm --prefix packages/cli ci && node packages/twins/scripts/build.mjs
 *   node .github/actions/agenttwin-check/pr-flow.e2e.mjs
 *
 * E2E_AGENT=codex uses that signed-in agent instead of the scripted one. Its contract varies, so exact wording may not match.
 * Needs npm (the app installs express and pg) and PostgreSQL binaries or Docker, like the CLI itself.
 */
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliCommand } from './gate.mjs';
import { proofLink } from './gate-report.mjs';
import { runAction } from './fixture/run-action.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = realpathSync(mkdtempSync(join(tmpdir(), 'agenttwin-pr-flow-')));
const origin = join(root, 'origin');
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const WRITE = "await pool.query('INSERT INTO orders (reference, amount) VALUES ($1, $2)', [reference, amount]);";
let mainSha;

before(() => {
  chmodSync(join(here, 'fixture/scripted-agent.mjs'), 0o755);
  cpSync(join(here, 'fixture/orders-api'), origin, { recursive: true });
  writeFileSync(join(origin, '.gitignore'), 'node_modules\n');
  execFileSync('npm', ['install', '--no-audit', '--no-fund'], { cwd: origin, stdio: 'ignore' });
  git(origin, 'init', '-q', '-b', 'main');
  git(origin, 'config', 'user.name', 'fixture');
  git(origin, 'config', 'user.email', 'fixture@example.test');
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'Orders API');
  mainSha = git(origin, 'rev-parse', 'HEAD');
});
after(() => { if (!process.env.KEEP) rmSync(root, { recursive: true, force: true }); else console.log(root); });

/** Commit one change on a branch from `from` and return its sha. */
function pullRequest(branch, change, from = 'main') {
  git(origin, 'checkout', '-q', '-B', branch, from);
  change(origin);
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', branch);
  const sha = git(origin, 'rev-parse', 'HEAD');
  git(origin, 'checkout', '-q', 'main');
  return sha;
}
const editApp = (from, to) => dir => {
  const file = join(dir, 'app.js'), text = readFileSync(file, 'utf8');
  assert.ok(text.includes(from));
  writeFileSync(file, text.replace(from, to));
};

let runs = 0;
function check(head, { agent = true, base = 'main', inputs = {} } = {}) {
  const temp = join(root, `run-${++runs}`), workspace = join(temp, 'workspace');
  mkdirSync(temp, { recursive: true });
  git(root, 'clone', '-q', origin, workspace);
  git(workspace, 'checkout', '-q', '--detach', head);
  // GitHub's check-run endpoint and the customer page's address, answered inside the step: a separate process, because the action runs synchronously here.
  const posted = join(temp, 'check-run.json');
  const bin = join(temp, 'fetch-to-file.mjs');
  writeFileSync(bin, `import { writeFileSync } from 'node:fs';
const real = globalThis.fetch;
globalThis.fetch = async (url, init) => {
  if (String(url) === 'https://agenttwin.si/proof/') return new Response(null, { status: 200 });
  if (!String(url).startsWith('https://api.github.test/')) return real(url, init);
  writeFileSync(${JSON.stringify(posted)}, init.body);
  return new Response(JSON.stringify({ id: 1, html_url: 'https://github.test/check/1' }), { status: 201 });
};`);
  const result = runAction({
    workspace, temp: join(temp, 'runner'), inputs: { version: 'source', mode: 'gate', base: `origin/${base}`, comment: 'false', token: 'not-a-token', ...inputs },
    event: { pull_request: { number: runs, head: { sha: head, repo: { full_name: 'acme/orders-api' } }, base: { sha: git(origin, 'rev-parse', base) }, labels: [], user: { login: 'dev' } } },
    env: {
      GITHUB_API_URL: 'https://api.github.test', NODE_OPTIONS: `--import=${bin}`, AGENTTWIN_TELEMETRY_DISABLED: '1', AGENTTWIN_AUDIT_SIGNING_KEY: '',
      ...(agent && process.env.E2E_AGENT
        ? { AGENTTWIN_CODING_AGENTS: process.env.E2E_AGENT }
        : { AGENTTWIN_CODING_AGENTS: 'claude', AGENTTWIN_CLAUDE_BIN: agent ? join(here, 'fixture/scripted-agent.mjs') : join(root, 'no-agent-here') }),
    },
  });
  const evidence = JSON.parse(readFileSync(join(result.artifacts['agenttwin-evidence'], 'evidence.json'), 'utf8'));
  if (process.env.KEEP) console.log(result.log, result.summary);
  return { ...result, workspace, evidence, checkRun: JSON.parse(readFileSync(posted, 'utf8')) };
}

function assertStopped(run, cause) {
  assert.equal(run.failed, true, run.log);
  assert.notEqual(run.checkRun.conclusion, 'success');
  assert.equal(run.evidence.pass, false);
  assert.match(run.outputs.cause, cause, run.log);
  assert.match(run.summary, cause);
}

function assertNotSetUp(run, previewCause) {
  assert.equal(run.failed, false, run.log);
  assert.equal(run.outputs.state, 'not-set-up');
  assert.equal(run.outputs.verdict, 'not-set-up');
  assert.equal(run.outputs.conclusion, 'neutral');
  assert.equal(run.checkRun.conclusion, 'neutral');
  assert.match(run.checkRun.output.title, /NOT tested against agreed outcomes/);
  assert.match(run.checkRun.output.title, /no contract is merged on the base branch/);
  assert.equal(run.outputs.receipt, '');
  assert.equal(run.outputs['proof-link'], '');
  assert.equal(run.artifacts['agenttwin-proof-receipt'], undefined);
  assert.equal(run.evidence.verdict, 'not-set-up');
  assert.equal(run.evidence.conclusion, 'neutral');
  assert.equal(run.evidence.pass, false);
  assert.equal(run.evidence.receipt, null);
  assert.equal(proofLink(run.evidence), undefined);
  assert.match(run.summary, /No proof receipt was issued/);
  assert.doesNotMatch(run.summary, /Proof receipt:/);
  if (previewCause) {
    assert.match(run.evidence.preview.cause, previewCause);
    assert.match(run.summary, previewCause);
  }
}

test('a fresh repository with no contract is not-set-up and previews the missing outcome without blocking', () => {
  const run = check(pullRequest('rename-local', editApp('const { reference, amount } = req.body;', 'const { reference, amount } = req.body ?? {};')), { agent: false });
  assertNotSetUp(run, /no independent expected outcome is declared for POST \/orders.*no coding agent is signed in on this runner/);
  assert.equal(run.evidence.contract.origin, 'none');
  assert.equal(run.evidence.preview.verdict, 'blocked');
  assert.deepEqual(run.evidence.coverage.uncovered, ['POST /orders']);
  assert.match(run.evidence.nextSteps.join(' '), /npx agenttwin contract.*commit \.agenttwin\/contract\.json/);
});

test('an order that is acknowledged but never saved fails the not-set-up preview while the app tests pass', () => {
  const head = pullRequest('acknowledge-only', editApp(WRITE, 'void amount;'));
  const run = check(head);
  assert.equal(spawnSync('npm', ['test'], { cwd: run.workspace }).status, 0, 'the app\'s own tests must pass on the seeded change');
  assertNotSetUp(run, /not met by this pull request: POST \/orders answered HTTP 201 but nothing was written in postgres orders: 0 of 1 expected/);
  assert.equal(run.evidence.commit.tested, head);
  assert.equal(run.evidence.preview.verdict, 'blocked');
  assert.equal(JSON.parse(readFileSync(join(run.artifacts['agenttwin-evidence'], 'unmet-contract.json'), 'utf8')).episodes[0].outcome.count, 1);
});

test('an order saved twice is shown as a failing not-set-up preview, and the expected count is not raised', () => {
  const run = check(pullRequest('retry-write', editApp(WRITE, `for (let attempt = 0; attempt < 2; attempt++) ${WRITE}`)));
  assertNotSetUp(run, /POST \/orders should leave 1 matching record in postgres orders and left 2 \(expected count from request-key input\.reference\)/);
  assert.equal(run.evidence.preview.verdict, 'blocked');
});

test('an outcome the repository commits is previewed without any agent, and holds the pull request to it after merge', () => {
  git(origin, 'checkout', '-q', '-b', 'with-oracle', 'main');
  mkdirSync(join(origin, '.agenttwin'));
  mkdirSync(join(origin, 'expected'));
  writeFileSync(join(origin, 'expected/orders.json'), JSON.stringify({ assertions: [{ service: 'postgres', path: '/orders', count: 1, where: { reference: 'A-1' } }] }));
  writeFileSync(join(origin, '.agenttwin/batch.json'), JSON.stringify({
    defaults: { auth: 'none', state: 'fresh' },
    operations: { 'postgres.query': { input: { reference: 'A-1', amount: 5 }, oracle: { file: 'expected/orders.json', index: 0 } } },
  }));
  const manifest = JSON.parse(readFileSync(join(origin, 'package.json'), 'utf8'));
  manifest.scripts['db:migrate'] = 'node migrate.js';
  writeFileSync(join(origin, 'package.json'), JSON.stringify(manifest, null, 2));
  cpSync(join(origin, 'server.js'), join(origin, 'migrate.js'));
  writeFileSync(join(origin, 'migrate.js'), readFileSync(join(origin, 'server.js'), 'utf8').replace(/import \{ app \}.*\n/, '').replace(/app\.listen.*/, 'await pool.end();'));
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'Declare what an order must leave behind');
  git(origin, 'checkout', '-q', 'main');

  const good = check(pullRequest('oracle-good', editApp('export const app', '// Orders HTTP API.\nexport const app'), 'with-oracle'), { agent: false, base: 'with-oracle' });
  assertNotSetUp(good);
  assert.equal(good.evidence.contract.origin, 'auto-committed-oracles');
  assert.equal(good.evidence.preview.verdict, 'clean');
  assert.equal(good.evidence.preview.contractVerified, true);
  assert.deepEqual(good.evidence.contract.expectations[0].source, { kind: 'declared-count', ref: 'expected/orders.json#assertions/0' });
  assert.ok(existsSync(join(good.artifacts['agenttwin-evidence'], '.agenttwin', 'contract.json')));

  const twice = check(pullRequest('oracle-twice', editApp(WRITE, `${WRITE} ${WRITE}`), 'with-oracle'), { base: 'with-oracle' });
  assertNotSetUp(twice, /declared in \.agenttwin\/batch\.json are not met: .* left 2/);
  assert.equal(twice.evidence.preview.verdict, 'blocked');
});

let fixed;
let passing;
test('the fixed pull request with no merged contract is a not-set-up clean preview and offers the generated contract', () => {
  const head = pullRequest('validate-amount', editApp(WRITE, `if (!Number.isInteger(amount)) return res.status(400).json({ error: 'amount must be an integer' });\n  ${WRITE}`));
  fixed = check(head);
  assertNotSetUp(fixed);
  assert.match(fixed.evidence.nextSteps.join(' '), /agenttwin-evidence.*commit/);
  assert.equal(fixed.evidence.preview.verdict, 'clean', fixed.log);
  assert.equal(fixed.evidence.preview.contractVerified, true, fixed.log);
  const { evidence } = fixed;
  assert.equal(evidence.contract.origin, 'auto-agent-on-base');
  assert.equal(evidence.contract.expectationsDeclaredAt, mainSha);
  assert.deepEqual(evidence.counts.workflows, { discovered: 1, covered: 1, uncovered: 0 });
  assert.deepEqual(evidence.contract.expectations[0].source, { kind: 'request-key', ref: 'input.reference' });
  assert.ok(evidence.counts.checks.passed > 0 && evidence.counts.checks.failed === 0);
  assert.equal(evidence.receipt, null);
  assert.equal(evidence.replay, null);
  assert.ok(existsSync(join(fixed.artifacts['agenttwin-evidence'], '.agenttwin', 'contract.json')), 'generated contract is offered to commit');
  assert.ok(existsSync(join(fixed.artifacts['agenttwin-evidence'], '.agenttwin', 'contract-results.json')), 'generated results are offered to commit');
});

test('with that contract committed, the gate judges as before and a deleted contract is not a way around it', () => {
  git(origin, 'checkout', '-q', 'main');
  for (const file of ['contract.json', 'contract-results.json'])
    cpSync(join(fixed.artifacts['agenttwin-evidence'], '.agenttwin', file), join(origin, '.agenttwin', file));
  git(origin, 'add', '-A');
  git(origin, 'commit', '-qm', 'Commit the reviewed contract');

  const good = check(pullRequest('comment-only', editApp('export const app', '// Orders HTTP API.\nexport const app')), { agent: false });
  assert.equal(good.failed, false, good.log);
  assert.equal(good.evidence.contract.origin, 'committed');
  assert.deepEqual([good.outputs.state, good.outputs.verdict, good.outputs.conclusion, good.checkRun.conclusion], ['passed', 'clean', 'success', 'success']);
  assert.match(good.outputs['proof-link'], /^https:\/\/agenttwin\.si\/proof\/#receipt=/);
  assert.equal(good.evidence.receipt.document.schema, 'agenttwin/proof-receipt-v1');
  passing = good;

  const bad = check(pullRequest('acknowledge-only-again', editApp(WRITE, 'void amount;')), { agent: false });
  assertStopped(bad, /POST \/orders answered HTTP 201 but nothing was written in postgres orders/);

  const removed = check(pullRequest('drop-contract', dir => rmSync(join(dir, '.agenttwin'), { recursive: true })));
  assertStopped(removed, /deletes \.agenttwin\/contract\.json/);

  const raised = check(pullRequest('raise-count', dir => {
    editApp(WRITE, `${WRITE}\n  ${WRITE}`)(dir);
    const file = join(dir, '.agenttwin/contract.json'), contract = JSON.parse(readFileSync(file, 'utf8'));
    contract.episodes[0].outcome.count = 2;
    writeFileSync(file, JSON.stringify(contract, null, 2));
  }), { agent: false });
  assertStopped(raised, /changes what counts as correct/);
  assert.match(raised.summary, /episodes\.create-order\.outcome\.count changed \(1 → 2\)/);
  assert.ok(readdirSync(raised.artifacts['agenttwin-evidence']).includes('evidence.json'));
});

test('an old fork from before setup was merged is blocked and told to update its branch', () => {
  const old = check(git(origin, 'rev-parse', 'validate-amount'), { agent: false });
  assertStopped(old, /update your branch/);
  assert.deepEqual([old.outputs.state, old.outputs.verdict, old.outputs.conclusion], ['blocked', 'blocked', 'action_required']);
  assert.match(old.evidence.nextSteps.join(' '), /Update your branch.*merge or rebase/);
  assert.equal(old.outputs.receipt, '');
  assert.equal(old.evidence.receipt, null);
});

test('a judged passing pull request publishes a receipt that replays from a fresh clone', () => {
  const { evidence } = passing;
  assert.equal(evidence.receipt.document.schema, 'agenttwin/proof-receipt-v1');
  assert.equal(passing.outputs.receipt, evidence.receipt.path);
  const clone = join(root, 'replay'), cli = cliCommand({ AT_VERSION: 'source' });
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'checkout', '-q', '--detach', evidence.replay.commit);
  cpSync(join(passing.artifacts['agenttwin-evidence'], '.agenttwin'), join(clone, '.agenttwin'), { recursive: true });
  const replay = () => {
    const run = spawnSync(cli[0], [...cli.slice(1), 'check-receipt', evidence.receipt.path, '--replay', '--json'], { cwd: clone, encoding: 'utf8', env: { ...process.env, AGENTTWIN_OFFLINE: '1', CI: '1' } });
    return JSON.parse(run.stdout);
  };
  const valid = replay();
  assert.deepEqual([valid.result, valid.replayed?.verdict], ['valid', 'clean'], JSON.stringify(valid));
  // The same receipt must not still validate on the seeded change.
  for (const file of ['app.js'])
    writeFileSync(join(clone, file), git(origin, 'show', `acknowledge-only-again:${file}`) + '\n');
  const changed = replay();
  assert.notEqual(changed.result, 'valid');
  assert.ok(['does-not-reproduce', 'could-not-replay'].includes(changed.result), JSON.stringify(changed));
});

test('a pull request that changes the input an outcome is checked with is stopped', () => {
  const head = pullRequest('weaken-input', dir => {
    editApp('const { reference, amount } = req.body;', 'const { reference, amount } = req.body;\n  if (amount === 1250) return res.status(201).json({ reference });')(dir);
    const file = join(dir, '.agenttwin/contract.json'), contract = JSON.parse(readFileSync(file, 'utf8'));
    contract.episodes[0].input.amount = 500;
    writeFileSync(file, JSON.stringify(contract, null, 2));
  });
  const run = check(head, { agent: false });
  assertStopped(run, /changes what counts as correct.*episodes\.create-order\.input\.amount changed \(1250 → 500\)/);
  assert.equal(run.outputs.verdict, 'could-not-verify');
  assert.equal(run.checkRun.conclusion, 'action_required');
  assert.equal(run.evidence.gateVerdict, 'could-not-verify');
});
