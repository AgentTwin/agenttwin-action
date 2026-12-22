import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateOutcome, gateMarkdown, gateCheckRunBody, proofLink, MARKER } from './gate-report.mjs';

const clean = {
  schema: 'agenttwin/verify-gate-v1',
  verdict: 'clean',
  headline: 'Clean: every affected episode, injected fault and permanent regression check passed.',
  episodes: [{ id: 'orders.create', status: 'passed', findings: 0 }],
  faults: [{ episodeId: 'orders.create', faultId: 'lost-response', injected: true, fired: true, findingConfirmed: false }],
  regressions: [{ id: 'checks', status: 'pass' }],
  checks: [{ episodeId: 'orders.create', check: 'acme/orders', expected: 1, observed: 1, passed: true }],
  receipt: { id: 'r1', path: '.agenttwin/receipts/r1.json', hash: 'a'.repeat(64), signed: true, signatureStatus: 'signed' },
};
const still = {
  ...clean,
  verdict: 'still-failing',
  headline: 'Still failing: orders.create under lost-response: expected 1, observed 2',
  namedCause: 'orders.create under lost-response: expected 1, observed 2',
  episodes: [{ id: 'orders.create', status: 'findings', findings: 1 }],
  checks: [{ episodeId: 'orders.create', check: 'acme/orders [lost-response]', expected: 1, observed: 2, passed: false }],
};
const could = {
  ...clean,
  verdict: 'could-not-verify',
  headline: 'Could not verify: permanent regression checks could not run',
  namedCause: 'permanent regression checks could not run',
  regressions: [{ id: 'checks', status: 'incomplete', cause: 'Docker unavailable' }],
};
const blocked = {
  ...clean,
  verdict: 'blocked',
  headline: 'Blocked: Contract is not verified on its current content; run the contract tool first.',
  namedCause: 'Contract is not verified on its current content; run the contract tool first.',
  episodes: [],
  faults: [],
  checks: [],
  receipt: null,
};

test('fixed or clean alone passes', () => {
  for (const verdict of ['clean', 'fixed']) {
    const o = gateOutcome({ ...clean, verdict });
    assert.equal(o.state, 'passed');
    assert.equal(o.conclusion, 'success');
    assert.equal(o.pass, true);
    assert.equal(o.fail, false);
  }
});

test('still-failing fails the check', () => {
  const o = gateOutcome(still);
  assert.equal(o.state, 'failed');
  assert.equal(o.conclusion, 'failure');
  assert.equal(o.pass, false);
  assert.equal(o.fail, true);
  const md = gateMarkdown(still, 1);
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /Still failing/);
  assert.match(md, /acme\/orders \[lost-response\]/);
  assert.match(md, /expected 1, observed 2/);
  assert.match(md, /Proof receipt/);
});

test('could-not-verify and blocked are action_required; neither is success or neutral', () => {
  const c = gateOutcome(could);
  assert.deepEqual({ state: c.state, conclusion: c.conclusion, pass: c.pass, fail: c.fail }, { state: 'could-not-verify', conclusion: 'action_required', pass: false, fail: true });
  assert.equal(c.cause, 'permanent regression checks could not run');
  const b = gateOutcome(blocked);
  assert.deepEqual({ state: b.state, conclusion: b.conclusion, pass: b.pass, fail: b.fail }, { state: 'blocked', conclusion: 'action_required', pass: false, fail: true });
  assert.match(b.cause, /Contract is not verified/);
  const mdBlocked = gateMarkdown(blocked, 3);
  assert.match(mdBlocked, /Not verified \/ failed and why/);
  assert.match(mdBlocked, /Contract is not verified/);
  assert.match(mdBlocked, /No proof receipt was produced/);
});

test('unknown verdicts fail closed and missing results are blocked', () => {
  const unknown = gateOutcome({ verdict: 'surprise' });
  assert.equal(unknown.conclusion, 'action_required');
  assert.equal(unknown.pass, false);
  const missing = gateOutcome(undefined);
  assert.equal(missing.state, 'blocked');
  assert.equal(missing.conclusion, 'action_required');
  assert.match(gateMarkdown(undefined, 7), /did not produce a result|no named cause/i);
});

test('check run body carries the mapped conclusion and named cause', () => {
  const body = gateCheckRunBody(could, gateOutcome(could), gateMarkdown(could, 0), 'a'.repeat(40));
  assert.equal(body.name, 'AgentTwin verify gate');
  assert.equal(body.head_sha, 'a'.repeat(40));
  assert.equal(body.conclusion, 'action_required');
  assert.match(body.output.summary, /permanent regression checks could not run/);
  const failBody = gateCheckRunBody(still, gateOutcome(still), gateMarkdown(still, 1), 'b'.repeat(40));
  assert.equal(failBody.conclusion, 'failure');
  const cleanBody = gateCheckRunBody(clean, gateOutcome(clean), gateMarkdown(clean, 0), 'c'.repeat(40));
  assert.equal(cleanBody.conclusion, 'success');
  const blockedBody = gateCheckRunBody(blocked, gateOutcome(blocked), gateMarkdown(blocked, 2), 'd'.repeat(40));
  assert.equal(blockedBody.conclusion, 'action_required');
});

test('gate markdown summarizes checked episodes, faults, regressions and unsigned receipts', () => {
  const md = gateMarkdown({ ...clean, receipt: { ...clean.receipt, signed: false, signatureStatus: 'unsigned' } }, 0);
  assert.match(md, /Episode `orders\.create`: passed/);
  assert.match(md, /Injected faults: 1/);
  assert.match(md, /lost-response on `orders\.create` fired/);
  assert.match(md, /Permanent regression `checks`: pass/);
  assert.match(md, /unsigned \(hash only\)/);
});

const notSetUp = {
  ...clean,
  verdict: 'not-set-up',
  headline: 'Not set up: this pull request was NOT tested against agreed outcomes — no contract is merged on the base branch; commit the generated contract from the agenttwin-evidence artifact to enable the gate',
  namedCause: 'no contract is merged on the base branch; preview blocked: no independent expected outcome is declared',
  receipt: null,
  episodes: [],
  faults: [],
  regressions: [],
  checks: [],
};

test('not-set-up is neutral and green, and never passes, publishes a receipt or a proof link', () => {
  const o = gateOutcome(notSetUp);
  assert.deepEqual({ state: o.state, conclusion: o.conclusion, pass: o.pass, fail: o.fail }, { state: 'not-set-up', conclusion: 'neutral', pass: false, fail: false });
  const evidence = {
    verdict: 'not-set-up', conclusion: 'neutral', pass: false, cause: notSetUp.namedCause,
    commit: { tested: 'a'.repeat(40), trackedFilesModified: false },
    repository: 'acme/orders', pullRequest: { number: 7 },
    contract: { origin: 'auto-agent-on-base', expectationsDeclaredAt: 'a'.repeat(40), sha256: null, verified: true, comparedWithBase: null, met: null, expectations: [], changedInPullRequest: [] },
    counts: {
      workflows: { discovered: 1, covered: 1, uncovered: 0 },
      episodes: { total: 1, passed: 0 }, checks: { total: 1, passed: 0, failed: 1 },
      faults: { injected: 0, fired: 0, findingsReplayed: 0 }, regressions: { total: 0, passed: 0 },
    },
    coverage: { uncovered: [] },
    episodes: [{ id: 'create-order', status: 'blocked' }], faults: [], regressions: [],
    checks: [{ episodeId: 'create-order', check: 'orders', expected: 1, observed: 0, passed: false }],
    alsoFailsOnBase: [],
    nextSteps: ['Review the generated contract in the agenttwin-evidence artifact and commit .agenttwin/contract.json on the base branch.'],
    preview: { verdict: 'blocked', conclusion: 'action_required', headline: 'Blocked: no verified contract', cause: 'no independent expected outcome is declared', contractVerified: false },
    receipt: { document: { schema: 'agenttwin/proof-receipt-v1' }, recordsCause: true },
    withheldReceipt: null,
  };
  assert.equal(proofLink(evidence), undefined);
  const md = gateMarkdown(notSetUp, 1, evidence, 'https://agenttwin.si/proof/#receipt=should-not-appear');
  assert.match(md, /NOT tested against agreed outcomes/);
  assert.match(md, /Preview result: `blocked`/);
  assert.match(md, /no independent expected outcome is declared/);
  assert.match(md, /❌ no independent expected outcome is declared/);
  assert.match(md, /No proof receipt/);
  assert.doesNotMatch(md, /Proof receipt:/);
  assert.doesNotMatch(md, /should-not-appear/);
  const body = gateCheckRunBody(notSetUp, o, md, 'e'.repeat(40));
  assert.equal(body.conclusion, 'neutral');
  assert.match(body.output.title, /NOT tested against agreed outcomes/);
  assert.match(body.output.title, /no contract is merged on the base branch/);
  assert.match(body.output.title, /commit .*agenttwin-evidence/);
});

test('not-set-up preview shows a clean preview and that the contract verified', () => {
  const evidence = {
    verdict: 'not-set-up', conclusion: 'neutral', pass: false, cause: notSetUp.namedCause,
    commit: { tested: 'a'.repeat(40), trackedFilesModified: false },
    repository: 'acme/orders', pullRequest: { number: 7 },
    contract: { origin: 'committed-verified-in-ci', expectationsDeclaredAt: 'a'.repeat(40), sha256: null, verified: true, comparedWithBase: null, met: null, expectations: [], changedInPullRequest: [] },
    counts: {
      workflows: { discovered: 1, covered: 1, uncovered: 0 },
      episodes: { total: 1, passed: 1 }, checks: { total: 1, passed: 1, failed: 0 },
      faults: { injected: 0, fired: 0, findingsReplayed: 0 }, regressions: { total: 0, passed: 0 },
    },
    coverage: { uncovered: [] },
    episodes: [{ id: 'create-order', status: 'passed' }], faults: [], regressions: [],
    checks: [{ episodeId: 'create-order', check: 'orders', expected: 1, observed: 1, passed: true }],
    alsoFailsOnBase: [], nextSteps: ['Merge this pull request to enable the gate.'],
    preview: { verdict: 'clean', conclusion: 'success', headline: 'Clean', cause: null, contractVerified: true },
    receipt: null, withheldReceipt: null,
  };
  const md = gateMarkdown(notSetUp, 0, evidence);
  assert.match(md, /Preview result: `clean`/);
  assert.match(md, /contract verified/i);
  assert.doesNotMatch(md, /Proof receipt:/);
});
