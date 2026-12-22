import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const action = readFileSync(join(here, 'action.yml'), 'utf8');
const readme = readFileSync(join(here, 'README.md'), 'utf8');

test('gate mode runs the gate, reports it, and uploads the proof receipt artifact', () => {
  assert.match(action, /mode:\n/);
  assert.match(action, /gate --json/);
  assert.match(action, /gate-report\.mjs/);
  assert.match(action, /actions\/upload-artifact@[a-f0-9]{40} # v4\.6\.2/);
  assert.match(action, /name: agenttwin-proof-receipt/);
  assert.match(action, /steps\.gate_report\.outputs\.receipt/);
  assert.match(action, /node "\$GITHUB_ACTION_PATH\/scope\.mjs"/);
});

test('the gate step fails closed and hands its evidence to the report and the artifact', () => {
  assert.match(action, /node "\$GITHUB_ACTION_PATH\/gate\.mjs" "\$RUNNER_TEMP"/);
  for (const name of ['AT_VERSION', 'AT_BASE', 'AT_HEAD', 'AT_ONBOARD']) assert.match(action, new RegExp(`${name}: \\$\\{\\{ inputs\\.`));
  assert.match(action, /rm -rf "\$RUNNER_TEMP\/agenttwin-gate-result\.json"/);
  assert.match(action, /"\$\{AT_CODE:-1\}" "\$RUNNER_TEMP\/agenttwin-evidence\/evidence\.json"/);
  assert.match(action, /name: agenttwin-evidence\n\s+path: .*agenttwin-evidence\n\s+include-hidden-files: true/);
  const gateStep = action.slice(action.indexOf('id: gate_run'), action.indexOf('id: gate_report'));
  assert.doesNotMatch(gateStep, /inputs\.token|GITHUB_TOKEN/, 'pull request code runs in this step');
});

test('action inputs and outputs expose the gate result and optional agent filter', () => {
  for (const input of ['mode:', 'agent-label:', 'agent-authors:', 'base:', 'head:', 'onboard:']) assert.ok(action.includes(input), `missing ${input}`);
  for (const output of ['verdict:', 'conclusion:', 'cause:', 'receipt:', 'contract-origin:', 'commit:']) assert.ok(action.includes(output), `missing ${output}`);
  assert.match(readme, /mode: gate/);
  assert.match(readme, /agent-label:/);
  assert.match(readme, /agent-authors:/);
  assert.match(readme, /check-receipt/);
  assert.match(readme, /action_required/);
  assert.match(readme, /never passes|never green|non-success/);
});
