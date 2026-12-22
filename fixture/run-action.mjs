/**
 * Runs this action's real action.yml locally: every `run` step in bash with its own env, conditions, outputs and
 * working directory. `uses` steps are not GitHub's code: setup-node is skipped and upload-artifact becomes a copy.
 * It covers the expressions action.yml uses and nothing more, and it is not a claim about GitHub's runners.
 */
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const actionPath = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const { parse } = createRequire(join(actionPath, '../../../packages/cli/package.json'))('yaml');

function evaluate(expression, context) {
  const source = expression.replace(/'[^']*'|\b[a-z_][\w-]*(?:\.[\w-]+)+/gi, token => token.startsWith("'") ? token : `get(${JSON.stringify(token)})`);
  const get = path => path.split('.').reduce((value, key) => value?.[key], context) ?? '';
  return Function('get', 'always', `return (${source})`)(get, () => true);
}
const fill = (text, context) => String(text).replace(/\$\{\{(.+?)\}\}/gs, (_, expression) => String(evaluate(expression.trim(), context)));

function outputs(file) {
  return Object.fromEntries(readFileSync(file, 'utf8').split('\n').filter(Boolean).map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]));
}

export function runAction({ workspace, temp, inputs = {}, event, env = {}, github = {} }) {
  const action = parse(readFileSync(join(actionPath, 'action.yml'), 'utf8'));
  for (const name of Object.keys(inputs)) if (!(name in action.inputs)) throw Error(`action.yml has no input ${name}`);
  mkdirSync(temp, { recursive: true });
  const eventFile = join(temp, 'event.json'), summaryFile = join(temp, 'summary.md');
  writeFileSync(eventFile, JSON.stringify(event));
  writeFileSync(summaryFile, '');
  const context = {
    github: { token: '', event_name: 'pull_request', repository: 'acme/orders-api', event, ...github },
    runner: { temp }, steps: {}, inputs: {},
  };
  for (const [name, spec] of Object.entries(action.inputs)) context.inputs[name] = inputs[name] ?? fill(spec.default ?? '', context);
  const artifacts = {}, log = [];
  let failed = false;
  action.runs.steps.forEach((step, index) => {
    const condition = step.if === undefined ? 'true' : String(step.if);
    if (failed && !condition.includes('always()')) return;
    if (!evaluate(condition, context)) return;
    if (step.uses) {
      if (!step.uses.startsWith('actions/upload-artifact@')) return;
      const path = resolve(workspace, fill(step.with.path, context));
      if (!existsSync(path)) { if (step.with['if-no-files-found'] === 'error') failed = true; return; }
      const target = join(temp, 'artifacts', step.with.name);
      cpSync(path, statSync(path).isDirectory() ? target : join(target, basename(path)), { recursive: true });
      artifacts[step.with.name] = target;
      return;
    }
    const outputFile = join(temp, `output-${index}`);
    writeFileSync(outputFile, '');
    const run = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', '-c', fill(step.run, context)], {
      cwd: resolve(workspace, step['working-directory'] ? fill(step['working-directory'], context) : '.'),
      encoding: 'utf8',
      env: {
        ...process.env, ...env,
        ...Object.fromEntries(Object.entries(step.env ?? {}).map(([name, value]) => [name, fill(value, context)])),
        GITHUB_ACTION_PATH: actionPath, GITHUB_WORKSPACE: workspace, RUNNER_TEMP: temp, GITHUB_OUTPUT: outputFile,
        GITHUB_STEP_SUMMARY: summaryFile, GITHUB_EVENT_PATH: eventFile, GITHUB_REPOSITORY: context.github.repository,
      },
    });
    log.push(`## ${step.name}\n${run.stdout}${run.stderr}`);
    if (step.id) context.steps[step.id] = { outputs: outputs(outputFile) };
    if (run.status !== 0) failed = true;
  });
  return {
    failed, artifacts, log: log.join('\n'), summary: readFileSync(summaryFile, 'utf8'),
    outputs: Object.fromEntries(Object.entries(action.outputs).map(([name, spec]) => [name, fill(spec.value, context)])),
  };
}
