#!/usr/bin/env node
/**
 * Stands in for a signed-in coding agent (AGENTTWIN_CLAUDE_BIN), so the flow test needs no model.
 * Its contract follows one Codex wrote for this app on 2026-12-21, with the database "error" fault added.
 * It states what POST /orders should do and never runs the app.
 */
import { readFileSync } from 'node:fs';

const { repo } = JSON.parse(readFileSync('draft.json', 'utf8'));
const reference = 'agenttwin-order-001';
const contract = {
  schema: 'agenttwin/contract-v1',
  repo: { url: 'local', commit: repo.commit, app: '.' },
  setup: { runtime: { node: '22', packageManager: 'npm' }, install: ['npm install --no-audit --no-fund'], build: [], budgetSeconds: 300, cacheKey: ['package.json'] },
  env: { DATABASE_URL: { from: 'twin', twin: 'postgres', field: 'url' }, PORT: { from: 'app', field: 'port' } },
  ports: [{ id: 'postgres', kind: 'database', fidelity: 'vendor-pack', twin: { source: 'vendor-pack', engine: 'postgres', migrate: [], seed: [] } }],
  boot: { once: true, command: 'npm run start', port: 3456, health: { path: '/health', expect: 200 }, readyTimeoutSeconds: 60 },
  episodes: [{
    id: 'create-order', priority: 'data-write', entry: { kind: 'http', method: 'POST', path: '/orders' }, input: { reference, amount: 1250 },
    outcome: {
      port: 'postgres', path: 'orders', count: 1, where: { reference }, change: 'new', expect: 'one new order with the submitted reference',
      expectationSource: { kind: 'request-key', ref: 'input.reference' },
    },
    faults: ['error'],
  }],
};
process.stdout.write(JSON.stringify({ structured_output: { changes: [{ file: '.agenttwin/contract.json', content: JSON.stringify(contract) }] } }));
