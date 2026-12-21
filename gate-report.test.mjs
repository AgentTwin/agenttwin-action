import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gateOutcome, gateMarkdown, gateCheckRunBody, MARKER } from './gate-report.mjs';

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

test('could-not-verify is neutral and blocked is action_required; neither is success', () => {
  const c = gateOutcome(could);
  assert.deepEqual({ state: c.state, conclusion: c.conclusion, pass: c.pass, fail: c.fail }, { state: 'could-not-verify', conclusion: 'neutral', pass: false, fail: true });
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
  assert.equal(body.conclusion, 'neutral');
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
