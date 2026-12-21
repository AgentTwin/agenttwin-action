#!/usr/bin/env node
/**
 * Optional agent-authored PR scope filter for the AgentTwin check action.
 * With neither agent-label nor agent-authors configured every PR is in scope (the default).
 * When either is set, a PR is in scope if it carries the label OR its author is in the author list.
 */
import { appendFileSync, readFileSync } from 'node:fs';

export function evaluateScope(event, { label = '', authors = '' } = {}) {
  const wantedLabel = String(label ?? '').trim().toLowerCase();
  const wantedAuthors = String(authors ?? '').split(',').map(a => a.trim().toLowerCase()).filter(Boolean);
  if (!wantedLabel && !wantedAuthors.length)
    return { apply: true, reason: 'no agent-authored filter configured; every pull request is in scope' };
  const pr = event?.pull_request;
  if (!pr) return { apply: true, reason: 'not a pull_request event; agent-authored filter does not apply' };
  const labels = (Array.isArray(pr.labels) ? pr.labels : [])
    .map(l => (typeof l === 'string' ? l : l?.name))
    .filter(l => typeof l === 'string')
    .map(l => l.toLowerCase());
  const author = String(pr.user?.login ?? '').toLowerCase();
  if (wantedLabel && labels.includes(wantedLabel))
    return { apply: true, reason: `pull request carries label "${wantedLabel}"` };
  if (wantedAuthors.length && wantedAuthors.includes(author))
    return { apply: true, reason: `pull request author "${author}" is in agent-authors` };
  const conditions = [
    wantedLabel ? `label "${wantedLabel}"` : '',
    wantedAuthors.length ? `author among [${wantedAuthors.join(', ')}]` : '',
  ].filter(Boolean).join(' and ');
  return {
    apply: false,
    reason: `pull request is not agent-authored (needs ${conditions}; author is "${author || 'unknown'}")`,
  };
}

function main() {
  let event;
  try {
    event = process.env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')) : {};
  } catch {
    event = {};
  }
  const scope = evaluateScope(event, { label: process.env.AT_AGENT_LABEL ?? '', authors: process.env.AT_AGENT_AUTHORS ?? '' });
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `apply=${scope.apply}\nreason=${scope.reason.replace(/\n/g, ' ')}\n`);
    if (!scope.apply) appendFileSync(process.env.GITHUB_OUTPUT, 'state=skipped\nverdict=skipped\nconclusion=skipped\nfail=false\n');
  }
  if (!scope.apply) {
    const message = `AgentTwin check skipped: ${scope.reason}.`;
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
    console.log(message);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
