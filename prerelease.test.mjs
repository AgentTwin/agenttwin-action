import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const action = readFileSync(join(here, 'action.yml'), 'utf8');
const readme = readFileSync(join(here, 'README.md'), 'utf8');

test('README states 0.3.50 is not yet published and legacy run mode works with 0.3.49', () => {
  assert.match(readme, /not yet\s+published/);
  assert.match(readme, /0\.3\.50/);
  assert.match(readme, /mode: run.*0\.3\.49|0\.3\.49.*mode: run/s);
});

test('action checks the requested CLI version is published before running', () => {
  assert.match(action, /id: preflight/);
  assert.match(action, /npm view "agenttwin@\$\{AT_VERSION\}" version/);
  assert.match(action, /not published on npm yet/);
  assert.match(action, /if \[ "\$AT_VERSION" = "source" \]/);
});

test('README documents the zero-config gate and evidence artifact from main', () => {
  assert.match(readme, /onboard: auto|`onboard` \| `auto`/);
  assert.match(readme, /agenttwin-evidence/);
  assert.match(readme, /contract-origin/);
  assert.match(readme, /AgentTwin\/agenttwin-action@v1/);
  assert.doesNotMatch(readme, /AgentTwin\/AgentTwin\/\.github\/actions\/agenttwin-check@main/);
});
