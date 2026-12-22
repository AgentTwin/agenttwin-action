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
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cliCommand } from './gate.mjs';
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

test('a fresh repository with nobody to declare an outcome is blocked, naming the workflow and why', () => {
  const run = check(pullRequest('rename-local', editApp('const { reference, amount } = req.body;', 'const { reference, amount } = req.body ?? {};')), { agent: false });
  assertStopped(run, /no independent expected outcome is declared for POST \/orders.*no coding agent is signed in on this runner/);
  assert.equal(run.outputs.verdict, 'blocked');
  assert.equal(run.checkRun.conclusion, 'action_required');
  assert.equal(run.evidence.contract.origin, 'none');
  assert.deepEqual(run.evidence.coverage.uncovered, ['POST /orders']);
});

test('an order that is acknowledged but never saved passes the app\'s tests and is stopped by the gate', () => {
  const head = pullRequest('acknowledge-only', editApp(WRITE, 'void amount;'));
  const run = check(head);
  assert.equal(spawnSync('npm', ['test'], { cwd: run.workspace }).status, 0, 'the app\'s own tests must pass on the seeded change');
  assertStopped(run, /met on base .* not met by this pull request: POST \/orders answered HTTP 201 but nothing was written in postgres orders: 0 of 1 expected/);
  assert.equal(run.evidence.commit.tested, head);
  assert.equal(JSON.parse(readFileSync(join(run.artifacts['agenttwin-evidence'], 'unmet-contract.json'), 'utf8')).episodes[0].outcome.count, 1);
});

test('an order saved twice is stopped, and the expected count is not raised to match', () => {
  const run = check(pullRequest('retry-write', editApp(WRITE, `for (let attempt = 0; attempt < 2; attempt++) ${WRITE}`)));
  assertStopped(run, /POST \/orders should leave 1 matching record in postgres orders and left 2 \(expected count from request-key input\.reference\)/);
});

test('an outcome the repository commits is used without any agent, and holds the pull request to it', () => {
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
  assert.equal(good.failed, false, good.log);
  assert.equal(good.evidence.contract.origin, 'auto-committed-oracles');
  assert.deepEqual(good.evidence.contract.expectations[0].source, { kind: 'declared-count', ref: 'expected/orders.json#assertions/0' });

  const twice = check(pullRequest('oracle-twice', editApp(WRITE, `${WRITE} ${WRITE}`), 'with-oracle'), { base: 'with-oracle' });
  assertStopped(twice, /declared in \.agenttwin\/batch\.json are not met: .* left 2/);
});

let fixed;
test('the fixed pull request passes with a receipt that replays from a fresh clone', () => {
  const head = pullRequest('validate-amount', editApp(WRITE, `if (!Number.isInteger(amount)) return res.status(400).json({ error: 'amount must be an integer' });\n  ${WRITE}`));
  fixed = check(head);
  assert.equal(fixed.failed, false, fixed.log);
  assert.deepEqual([fixed.outputs.verdict, fixed.outputs.conclusion, fixed.checkRun.conclusion, fixed.checkRun.head_sha], ['clean', 'success', 'success', head]);
  const { evidence } = fixed;
  assert.equal(evidence.contract.origin, 'auto-agent-on-base');
  assert.equal(evidence.contract.expectationsDeclaredAt, mainSha);
  assert.deepEqual(evidence.counts.workflows, { discovered: 1, covered: 1, uncovered: 0 });
  assert.deepEqual(evidence.contract.expectations[0].source, { kind: 'request-key', ref: 'input.reference' });
  assert.ok(evidence.counts.checks.passed > 0 && evidence.counts.checks.failed === 0);
  assert.equal(evidence.receipt.document.schema, 'agenttwin/proof-receipt-v1');
  assert.match(fixed.outputs['proof-link'], /^https:\/\/agenttwin\.si\/proof\/#receipt=/);

  const clone = join(root, 'replay'), cli = cliCommand({ AT_VERSION: 'source' });
  git(root, 'clone', '-q', origin, clone);
  git(clone, 'checkout', '-q', '--detach', evidence.replay.commit);
  cpSync(join(fixed.artifacts['agenttwin-evidence'], '.agenttwin'), join(clone, '.agenttwin'), { recursive: true });
  const replay = () => {
    const run = spawnSync(cli[0], [...cli.slice(1), 'check-receipt', evidence.receipt.path, '--replay', '--json'], { cwd: clone, encoding: 'utf8', env: { ...process.env, AGENTTWIN_OFFLINE: '1', CI: '1' } });
    return JSON.parse(run.stdout);
  };
  const valid = replay();
  assert.deepEqual([valid.result, valid.replayed?.verdict], ['valid', 'clean'], JSON.stringify(valid));
  // The same receipt must not reproduce on the seeded change.
  writeFileSync(join(clone, 'app.js'), git(origin, 'show', 'acknowledge-only:app.js') + '\n');
  assert.equal(replay().result, 'does-not-reproduce');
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
  assert.match(raised.summary, /count 1 → 2/);
  assert.ok(readdirSync(raised.artifacts['agenttwin-evidence']).includes('evidence.json'));
});

test('a pull request that changes the input an outcome is checked with is stopped', () => {
  const head = pullRequest('weaken-input', dir => {
    editApp('const { reference, amount } = req.body;', 'const { reference, amount } = req.body;\n  if (amount === 1250) return res.status(201).json({ reference });')(dir);
    const file = join(dir, '.agenttwin/contract.json'), contract = JSON.parse(readFileSync(file, 'utf8'));
    contract.episodes[0].input.amount = 500;
    writeFileSync(file, JSON.stringify(contract, null, 2));
  });
  const run = check(head, { agent: false });
  assertStopped(run, /changes what counts as correct \(episode create-order changed its test input\)/);
  assert.equal(run.outputs.verdict, 'could-not-verify');
  assert.equal(run.checkRun.conclusion, 'neutral');
  assert.equal(run.evidence.gateVerdict, 'clean');
});
