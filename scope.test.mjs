import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evaluateScope } from './scope.mjs';

const pr = (overrides = {}) => ({
  pull_request: {
    user: { login: 'some-human' },
    labels: [{ name: 'bug' }],
    ...overrides,
  },
});

test('defaults to every pull request when no agent filter is configured', () => {
  assert.deepEqual(evaluateScope(pr(), {}), { apply: true, reason: 'no agent-authored filter configured; every pull request is in scope' });
  assert.equal(evaluateScope(pr(), { label: '', authors: '' }).apply, true);
});

test('label filter applies to labelled PRs and skips others', () => {
  const enabled = evaluateScope(pr({ labels: [{ name: 'agent-authored' }, { name: 'bug' }] }), { label: 'agent-authored' });
  assert.equal(enabled.apply, true);
  assert.match(enabled.reason, /label "agent-authored"/);
  const skipped = evaluateScope(pr(), { label: 'Agent-Authored' });
  assert.equal(skipped.apply, false);
  assert.match(skipped.reason, /not agent-authored/);
});

test('author list matches logins case-insensitively and combines with label as either-match', () => {
  const byAuthor = evaluateScope(pr({ user: { login: 'Copilot' } }), { authors: 'dependabot[bot], copilot' });
  assert.equal(byAuthor.apply, true);
  assert.match(byAuthor.reason, /author "copilot"/);
  const byLabel = evaluateScope(pr({ user: { login: 'human' }, labels: ['agent-authored'] }), { label: 'agent-authored', authors: 'bot' });
  assert.equal(byLabel.apply, true);
  const neither = evaluateScope(pr({ user: { login: 'human' }, labels: ['bug'] }), { label: 'agent-authored', authors: 'bot' });
  assert.equal(neither.apply, false);
});

test('non-PR events are not skipped by a PR author/label filter', () => {
  assert.equal(evaluateScope({}, { label: 'agent-authored' }).apply, true);
});
