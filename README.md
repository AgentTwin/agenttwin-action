# AgentTwin GitHub Action

Public home of the AgentTwin composite GitHub Actions. The source of truth lives in
[`AgentTwin/AgentTwin`](https://github.com/AgentTwin/AgentTwin) under `.github/actions/`; this repository publishes the
self-contained action files so customer workflows can pin them with a stable ref such as `@v1`.

> **Prerelease status (2026-12-21):** `mode: gate` requires npm `agenttwin` **0.3.50 or newer**, which is **not yet published** — npm `latest` is `0.3.49`. Until `agenttwin@0.3.50` is published and approved on npm, the default `version: 0.3.50` or `mode: gate` will stop with an explicit `agenttwin@0.3.50 is not published on npm yet` error instead of running. The legacy `mode: run` check works today with `version: 0.3.49`:
>
> ```yaml
> - uses: AgentTwin/agenttwin-action@v1
>   with:
>     version: 0.3.49   # latest published CLI; works with mode: run today
>     mode: run
> ```
>
> Once `npm view agenttwin version` reports `0.3.50`, the default and the gate examples below work as written.
> Pin `version` in your workflow for reproducible checks, or pass a newer published version.

## AgentTwin check

Runs AgentTwin on each pull request. It has two modes:

- `mode: gate` (the merge gate): runs the affected contract episodes (all episodes are treated as affected unless the contract declares narrower dependencies), injects their declared faults, runs the permanent baseline-owned regression checks, and verifies the result on the pull request's code. Every judged outcome writes a portable `agenttwin/proof-receipt-v1` receipt and uploads it as the `agenttwin-proof-receipt` artifact, plus an `agenttwin-evidence` artifact with the evidence needed to replay and inspect the result. While the base branch tip has no merged contract, the check reports `not-set-up`: neutral, job green, preview only, with no proof receipt or proof link.
- `mode: run` (default, legacy): runs `npx agenttwin --yes --json`, picks the workflow with the most money at risk and reports what broke.

### Merge-gate workflow example

```yaml
# .github/workflows/agenttwin.yml
name: AgentTwin
on: pull_request
permissions:
  contents: read
  checks: write          # publish the verify gate check run
  pull-requests: write   # only for the comment
jobs:
  gate:
    runs-on: ubuntu-latest
    timeout-minutes: 20
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0   # the gate compares base...head and loads baseline regressions
      - uses: AgentTwin/agenttwin-action@v1
        with:
          version: 0.3.50        # pin the CLI version (requires npm agenttwin 0.3.50+)
          mode: gate
          # Optional: what to do with no verified contract. auto (default) runs setup
          # as a preview when the base branch has no merged contract; off skips
          # automatic setup (a base branch without a contract still reports not-set-up).
          # onboard: auto
          # Optional: apply only to agent-authored PRs. Default is all PRs.
          # A PR is in scope if it carries this label OR its author is in the list.
          # agent-label: agent-authored
          # agent-authors: dependabot[bot],my-coding-agent
        env:
          # Optional: sign the proof receipt with Ed25519 (PKCS#8 PEM). Without a key the receipt is plainly unsigned.
          AGENTTWIN_AUDIT_SIGNING_KEY: ${{ secrets.AGENTTWIN_AUDIT_SIGNING_KEY }}
```

The gate judges a pull request with a verified `.agenttwin/contract.json` merged on the current base branch (run `agenttwin contract` locally and commit the contract and its verification results). If the base branch tip has no merged contract, the check reports `not-set-up` (`neutral`, job green) and never passes the pull request: automatic setup may still run as a neutral preview (including failures), and the generated contract is offered in the `agenttwin-evidence` artifact to review and commit. A pull request that adds the first contract follows the same rule and its preview shows whether the contract verified. Once a contract is merged on the base tip, later pull requests are judged against it and only when every contract field matches the contract at the fork point; a pull request branched before setup or one that deletes the contract is blocked, an old branch gets "update your branch" next steps, and an unreadable or unresolvable base fails closed. The gate never takes an expected count from a run. [docs/GITHUB_GATE.md](docs/GITHUB_GATE.md) has the full rules, how a team moves from `not-set-up` to required, the evidence format and the limits.

Gate mode needs `agenttwin` 0.3.50 or later, which was not on npm as of 2026-12-21 (see the prerelease note above). An older version reports `blocked` with that cause. `version: source` runs the CLI from the action's own checkout and only works when this action is used inside the [`AgentTwin/AgentTwin`](https://github.com/AgentTwin/AgentTwin) repository, not from this standalone public repository.

### Gate results

| Gate verdict | Meaning | State output | Check conclusion |
| --- | --- | --- | --- |
| `fixed` or `clean` | The recorded failure no longer reproduces, or every affected episode, injected fault, and permanent regression check passed. | `passed` | `success` |
| `still-failing` | A clean outcome failed, a fault finding reproduced on replay, or a permanent regression check failed. | `failed` | `failure` |
| `could-not-verify` | An outcome could not be proven (for example a finding was not confirmed by replay, an episode finished incomplete, a regression check was incomplete, or the base contract could not be read). | `could-not-verify` | `action_required` |
| `blocked` | No independent outcome is declared, a declared outcome was not met, the contract is invalid or deleted, the branch predates setup and must be updated, or an episode could not run. | `blocked` | `action_required` |
| `not-set-up` | No contract is merged on the current base branch tip, so the pull request was NOT tested against agreed outcomes. Automatic setup may still run as a neutral preview (including failures) and the generated contract is in the `agenttwin-evidence` artifact to commit. | `not-set-up` | `neutral` |

Only `fixed` or `clean` succeeds. `still-failing` fails. `could-not-verify` and `blocked` publish `action_required`, so neither satisfies a required check run, and both carry the named cause in the output `cause` and the check summary; the action also fails its final step so the job is never green for them. `not-set-up` is the only neutral state: it never sets a pass, never fails the job, and issues no proof receipt or proof link. Its check title says the pull request was NOT tested against agreed outcomes, names the reason, and gives the next step to finish setup; its preview shows the setup result, including any failure. When `comment: true`, the same short summary is posted as one sticky PR comment. The check summary lists the episodes run, faults injected, permanent regression checks, failed checks, a not-set-up preview, and why anything could not be verified. The proof receipt path is exposed as the `receipt` output (empty for `not-set-up`) and uploaded as an artifact; anyone can re-check it offline:

```bash
npx agenttwin check-receipt .agenttwin/receipts/<id>.json
npx agenttwin check-receipt .agenttwin/receipts/<id>.json --replay
```

`--replay` re-runs the recorded episodes and confirms the verdict reproduces. Possible results are `valid`, `tampered`, `signature-invalid`, `does-not-reproduce`, and `could-not-replay` (with a named cause); `could-not-replay` is never valid.

### Gate inputs and outputs

| Input | Default | What it does |
| --- | --- | --- |
| `version` | `0.3.50` | The agenttwin version to run, or `source` in gate mode (in-repo checkout only). Needs npm 0.3.50+. |
| `working-directory` | `.` | The app's folder in a monorepo. |
| `mode` | `run` | `gate` enables the merge gate; `run` keeps the legacy scan-and-test check. |
| `base` | pull request base / default branch | Base ref for the gate comparison and baseline regressions; the current tip of this base also decides whether the repository is set up. |
| `head` | checked-out commit | Head ref for the gate. |
| `onboard` | `auto` | What to do without a verified contract: `auto` runs automatic setup as a neutral preview when the base branch has no merged contract; `off` skips automatic setup (the check still reports `not-set-up` while the base tip has no contract). |
| `agent-label` | empty | When set with `agent-authors`, only run for PRs carrying this label or authored by a listed login. Empty means all PRs. |
| `agent-authors` | empty | Comma-separated GitHub logins; combined with `agent-label` as either-match. Empty means all PRs. |
| `fail-on` | `findings` | Legacy run mode only: `findings`, `incomplete`, or `never`. |
| `comment` | `true` | Posts one summary comment on the PR and updates it on each run. Skipped for PRs from forks. |
| `token` | `${{ github.token }}` | Token used only to post the comment and publish the gate check run. Needs `checks: write` for the gate check run and `pull-requests: write` for the comment. |

Outputs are `state`, `verdict`, `conclusion`, `cause`, `receipt`, `contract-origin`, `commit` (the commit actually tested) and `proof-link`. For `not-set-up`, `receipt` and `proof-link` are empty. The `agenttwin-evidence` artifact holds `evidence.json`, the generated or committed contract to review (`.agenttwin/contract.json`, or `unmet-contract.json` when automatic verification failed), and the files needed to replay a receipt. In gate mode a PR outside the optional agent-authored filter is skipped (`state=skipped`, `verdict=skipped`, `conclusion=skipped`) and does not fail.

A first contract is merged by reviewing the generated or added `.agenttwin/contract.json` and `.agenttwin/contract-results.json` (for example from `agenttwin-evidence`), committing both on the base branch, and then requiring the AgentTwin check: later pull requests are judged against that contract, old branches need updating, and failures block.

## Legacy run mode

```yaml
# .github/workflows/agenttwin.yml
name: AgentTwin
on: pull_request
permissions:
  contents: read
  pull-requests: write   # only for the comment
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: AgentTwin/agenttwin-action@v1
        with:
          version: 0.3.49        # works today; use 0.3.50+ once published
          fail-on: findings      # or: incomplete, never
```

The legacy output `state` is one of `tested`, `findings`, `partly-tested` or `couldnt-run`.

The run uses `AGENTTWIN_OFFLINE=1`: no sign-in, no telemetry, no upload. Costs appear only where the run recorded an
amount. The comment shows the cost per incident from `result.json`, never an invented price.

## Container variant

The `agenttwin-run/` folder holds the container-based scan action (no Node.js install or npm token on the runner):

```yaml
- uses: AgentTwin/agenttwin-action/agenttwin-run@v1
  with:
    image: ghcr.io/agenttwin/agenttwin:latest
    fail-on: findings
```

See [`agenttwin-run/README.md`](agenttwin-run/README.md) for its inputs and output.

## Pinning and versions

- `@v1` tracks the latest v1-compatible copy of these actions.
- Pin a CLI version with `with: version: 0.3.50` (the action defaults to CLI `0.3.50`, which requires the 0.3.50 npm
  release to be published first; use `version: 0.3.49` with `mode: run` until then). Before running, the action checks
  that the requested version exists on npm and fails with a named error if it does not. Release notes and CLI
  downloads: [npm `agenttwin`](https://www.npmjs.com/package/agenttwin).
- No secrets are required to run the check. The optional `AGENTTWIN_AUDIT_SIGNING_KEY` is only for signing receipts and
  stays in your repository's secrets.

## Development

The action scripts have no npm dependencies. Run the unit tests with Node 22+:

```sh
node --test *.test.mjs
node --test agenttwin-run/report.test.mjs
```

The optional end-to-end check (`node pr-flow.e2e.mjs`) exercises the action against the fixture app and the source CLI (`version: source`); it is not part of the unit test run and needs an `AgentTwin/AgentTwin` source checkout with its CLI installed and twins built. See [docs/GITHUB_GATE.md](docs/GITHUB_GATE.md#test-it-locally).

## License

MIT. See [`LICENSE`](LICENSE).
