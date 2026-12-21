import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdown, outcome, MARKER } from './report.mjs';

const found = { status: 'findings', seed: '42', workflow: { title: 'POST /api/pay', entrypoint: 'server.js#POST /api/pay' },
  findings: [{ title: 'Charge made twice after a lost reply', severity: 'high' }, { title: 'Analytics event twice', severity: 'low' }],
  cost: [{ title: 'Charge made twice after a lost reply', estimate: { perIncident: 25, currency: 'USD' } }], gaps: [{ title: 'Twilio', calls: 2 }], fix: { status: 'proposed', title: 'Pass an idempotency key' } };

test('a finding fails the check and shows its recorded cost', () => {
  assert.deepEqual(outcome(found, 1), { state: 'findings', headline: '1 problem found in POST /api/pay.', fail: true });
  const md = markdown(found, 1);
  assert.ok(md.startsWith(MARKER));
  assert.match(md, /\| Charge made twice after a lost reply \| high \| \$25\.00 each time \|/);
  assert.doesNotMatch(md, /Analytics/);
  assert.match(md, /Not checked: Twilio/);
  assert.match(md, /\*\*Fix:\*\* Pass an idempotency key/);
});
test('fail-on decides what fails', () => {
  assert.equal(outcome(found, 1, 'never').fail, false);
  assert.equal(outcome({ status: 'incomplete', workflow: { title: 'x' } }, 3).fail, false);
  assert.equal(outcome({ status: 'incomplete', workflow: { title: 'x' } }, 3, 'incomplete').fail, true);
  assert.equal(outcome({ status: 'passed', workflow: { title: 'x' } }, 0, 'incomplete').fail, false);
});
test('no result is a plain "couldn\'t run"', () => {
  assert.match(markdown(undefined, 3), /Couldn't run: AgentTwin stopped before writing a result \(exit 3\)/);
});
