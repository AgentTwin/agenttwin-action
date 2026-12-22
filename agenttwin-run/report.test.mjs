import { test } from 'node:test';
import assert from 'node:assert/strict';
import { outcome, summary } from './report.mjs';

test('a run that wrote no result fails the check and never says no findings', () => {
  assert.deepEqual(outcome(undefined, 'findings', 0), { state: 'couldnt-run', findings: [], fail: true });
  assert.match(summary(undefined, 0), /nothing was tested/);
  assert.doesNotMatch(summary(undefined, 0), /No findings/);
});

test('only a passed or fixed result from a successful exit is tested', () => {
  for (const status of ['passed', 'fixed']) assert.deepEqual(outcome({ status, findings: [] }, 'findings', 0), { state: 'tested', findings: [], fail: false });
  for (const status of ['incomplete', 'error', undefined]) assert.deepEqual(outcome({ status }, 'findings', 0), { state: 'partly-tested', findings: [], fail: true });
});

test('a passing result from a failed process is not tested, unless fail-on is never', () => {
  for (const status of ['passed', 'fixed']) {
    assert.deepEqual(outcome({ status, findings: [] }, 'findings', 2), { state: 'partly-tested', findings: [], fail: true });
    assert.deepEqual(outcome({ status, findings: [] }, 'findings', 1), { state: 'partly-tested', findings: [], fail: true });
    assert.deepEqual(outcome({ status, findings: [] }, 'never', 2), { state: 'partly-tested', findings: [], fail: false });
    assert.deepEqual(outcome({ status, findings: [] }), { state: 'partly-tested', findings: [], fail: true });
  }
  assert.match(summary({ status: 'passed', findings: [] }, 2), /reported passed but exited with code 2, so it is not a pass/);
  assert.doesNotMatch(summary({ status: 'passed', findings: [] }, 2), /No findings/);
});

test('findings fail unless the workflow asked never to', () => {
  const found = { status: 'findings', findings: [{ title: 'Charge made twice', severity: 'high' }] };
  assert.equal(outcome(found, 'findings', 1).fail, true);
  assert.equal(outcome(found, 'never', 1).fail, false);
  assert.equal(outcome(found, 'never', 1).state, 'findings');
  assert.match(summary(found, 1), /\*\*high\*\* Charge made twice/);
});
