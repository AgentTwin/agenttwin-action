# The GitHub gate

The gate runs a pull request's workflows against local twins and compares what they left behind with what they were declared to leave behind. It passes only when every declared outcome was observed. Before a repository has a contract merged on its base branch, the gate reports `not-set-up` (neutral, job green) instead of blocking, and may still show automatic setup as a preview. This page covers what happens in a repository that has never used AgentTwin, how a team moves from `not-set-up` to a required gate, what the gate produces, and what it does not prove.

## Add it

One file, on the default branch:

```yaml
# .github/workflows/agenttwin.yml
name: AgentTwin
on: pull_request
permissions:
  contents: read
  checks: write          # publish the check run
  pull-requests: write   # only for the comment
jobs:
  gate:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0                                      # the gate needs the base commit
          ref: ${{ github.event.pull_request.head.sha }}      # receipts then name a commit you can check out
      - uses: AgentTwin/agenttwin-action@v1
        with:
          mode: gate
          version: 0.3.50
```

As of 2026-12-21 `agenttwin` 0.3.50 has to be on npm before this works: 0.3.49, the newest published version then, has no `gate` command, and the check reports `blocked` saying so. The action's preflight also stops with an explicit error while the requested version is not published. `version: source` runs the CLI from the action's own checkout and removes the npm requirement only inside the `AgentTwin/AgentTwin` repository, not from this standalone public repository.

## What it does

| The pull request's checkout / base has | What the gate does |
| --- | --- |
| no contract on the current base branch tip (including a first-contract pull request) | `not-set-up`: neutral, job green, never a pass. The check title says the pull request was NOT tested against agreed outcomes, names the reason, and gives the next step to finish setup. Automatic setup may still run as a neutral preview (including failures), and the generated contract is offered in the `agenttwin-evidence` artifact to review and commit. A pull request adding the first contract follows the same rule and its preview shows whether that contract verified. The decision uses the current base branch tip, not just the fork point. |
| a verified `.agenttwin/contract.json` on the checked-out pull request, with a contract merged on the base tip | Judges the pull request with it, only when every field matches the contract at the fork point (expected outcomes, test inputs, entry points, faults, `boot`, `repo.app`, `env`, `setup`, `ports` and the rest; an added episode is allowed). Any change is `could-not-verify`, naming the field. |
| a base contract that cannot be read (invalid JSON, not a contract, or an unresolvable base/fork point) | Fails closed as `could-not-verify`, naming what could not be read. An unreadable or unresolvable base is never treated as `not-set-up`. |
| a base tip with a contract, but a pull request branched before setup was merged | `blocked`, with "update your branch" as the next step. An old fork cannot bypass the gate by adding its own contract; merge or rebase the base and push again. |
| a base tip with a contract, and a pull request that deletes it | `blocked` as before: deleting the contract is not a way past it. |
| a contract that is not verified for this commit | Pins `repo.commit` to the tested commit, changes nothing else, and verifies it. If the pull request also changed any part of the contract, the result is `could-not-verify`, naming the field. |
| no merged contract on the base tip, but outcomes declared in `.agenttwin/batch.json` | Automatic setup builds a contract from those committed assertions as a neutral preview and verifies it. If they are not met, the preview shows the failure and the result stays `not-set-up`. |
| no merged contract on the base tip, and a coding agent is signed in on the runner | The agent writes a contract on the **base** commit, then the gate previews it on the pull request as `not-set-up`, including any failure it finds. |
| no merged contract on the base tip, neither committed oracles nor an agent | `not-set-up` (neutral). The preview names each workflow found and what is undeclared, and the next step explains how to commit a contract. |

Set `onboard: off` to skip automatic setup. A repository with no contract on the base branch tip still reports `not-set-up` with the setup next step; a pull request with a merged base contract is judged as usual.

### Moving from not set up to required

1. Open a pull request. While the base branch tip has no contract, the check reports `not-set-up`: neutral, job green, never a pass, and no proof receipt or proof link. The check title states that the pull request was NOT tested against agreed outcomes and gives the reason and next setup step.
2. Let automatic setup run, or run `npx agenttwin contract` locally. The preview in the check summary shows the result of automatic setup, including any failure it found, and whether the contract verified. The `agenttwin-evidence` artifact carries the generated contract (`.agenttwin/contract.json` and its results, or `unmet-contract.json` when automatic verification failed).
3. A person reviews the expected outcomes. Take `.agenttwin/contract.json` and `.agenttwin/contract-results.json` from `agenttwin-evidence` (or from the first-contract pull request), fix any preview failure, and commit both on the base branch.
4. Once the contract is merged on the base branch tip, later pull requests are judged against it, and only `clean`/`fixed` pass. Require the AgentTwin check in branch protection at that point. Old branches from before setup are blocked with an "update your branch" next step, and deleting the contract stays blocked.

### Expected counts are declared, never measured

Every expected count needs an `expectationSource`: a key the request supplied, a write the workflow causes, a business rule, or a count cited from a file. The gate never copies a count from a run into a contract, and it ignores the CLI's suggested patches because they carry observed counts.

The agent works on the base commit for the same reason. An expectation written by something that has read the pull request's code can agree with the pull request's bug. When there is no separate base commit, the gate does not ask an agent.

The same rule covers an episode's test input and entry point: changing what value an outcome is checked with is listed and refused like changing the outcome. A contract written in CI has not been reviewed by a person, and the summary says so. It is shown as a neutral preview while the base branch has no merged contract, and the preview is only clean if it exercises every state-changing workflow in the files that changed. If a changed file cannot be traced to a workflow, every state-changing workflow found must have been exercised. Any failure stays visible in the preview; the result is still `not-set-up` until a contract is merged.

### Let an agent do the onboarding

The gate uses a coding agent already signed in on the runner. For Codex, add this before the gate step:

```yaml
      - run: |
          npm install -g @openai/codex
          printenv OPENAI_API_KEY | codex login --with-api-key
        env:
          OPENAI_API_KEY: ${{ secrets.OPENAI_API_KEY }}
```

The agent receives a copy of the base commit's source. Pull request code then runs as the same user on the same runner and could read that login, so use a key with a low limit. GitHub does not give secrets to pull requests from forks: while the base branch has no merged contract those show a `not-set-up` preview with the setup failure, and once a contract is merged, forks are judged against it or blocked when the branch predates setup or deletes the contract. This sign-in step has not been run on a GitHub runner yet.

Onboarding costs a second install and boot on each pull request. Committing a reviewed contract avoids that and makes later pull requests required to meet it: take `.agenttwin/contract.json` and `.agenttwin/contract-results.json` from the `agenttwin-evidence` artifact, read the outcomes, and commit both on the base branch. When automatic verification failed, the artifact's `unmet-contract.json` is the contract that was tried; fix it and commit the verified contract instead.

## What comes out

| Verdict | Check conclusion | Job |
| --- | --- | --- |
| `clean`, `fixed` | `success` | passes |
| `still-failing` | `failure` | fails |
| `could-not-verify` | `action_required` | fails |
| `blocked` | `action_required` | fails |
| `not-set-up` | `neutral` | green (not a pass) |

The gate publishes only `success` for `clean`/`fixed`, `failure` for `still-failing`, and `action_required` for `could-not-verify` and `blocked`. `not-set-up` is the one neutral result: it keeps the job green but never publishes a pass, a proof receipt, or a proof link, and its check title says the pull request was NOT tested against agreed outcomes, names the reason, and gives the next step to finish setup. Requiring the job itself in branch protection is still recommended once a contract is merged.

An unmet declared outcome is currently `blocked` when the base branch has a contract, the CLI's own category for it, with the cause in words:

> Blocked: the outcome declared and met on base 9ce573915d79 is not met by this pull request: POST /orders answered HTTP 201 but nothing was written in postgres orders: 0 of 1 expected matching record

When the base branch tip has no contract yet, automatic setup shows the same failure in its preview while the check stays `not-set-up` neutral.

The job summary and the pull request comment show the repository, tested commit, base, where the contract came from, counts, what counts as correct, which discovered workflows were not checked, and for `not-set-up` the preview result, including any failure it found. The `cause` output and check title carry the not-set-up reason and next step; `evidence.preview.cause` keeps the preview's own failure text.

### The customer link

The summary and the `proof-link` output hold a link to `https://agenttwin.si/proof/` that shows the receipt to someone outside the repository. The receipt is inside the link, after the `#`, so opening it does not upload anything, and anyone given the link can read it. No link is given when:

- the pull request is `not-set-up` (no proof receipt is issued at all);
- the page does not answer (it was not live on 2026-12-21);
- the receipt does not hold the cause shown on the pull request, or the CLI's passing receipt was not accepted;
- tracked files were modified during the run, which includes a committed contract verified in CI;
- the link would be longer than 8,000 characters.

### Artifacts

- `agenttwin-proof-receipt`: the `agenttwin/proof-receipt-v1` file. It is not produced for `not-set-up`, which never issues a proof receipt.
- `agenttwin-evidence`: `evidence.json`, the receipt when one was issued, and the contract it was made with. For `not-set-up` it holds the neutral preview in `evidence.json` and the generated contract to review and commit (`.agenttwin/contract.json` and results, or `unmet-contract.json` when automatic verification failed). When a declared outcome was not met, `unmet-contract.json` is the contract that was tried.

`evidence.json` has schema `agenttwin/gate-evidence-v1` and is meant for other tools to read:

| Field | Meaning |
| --- | --- |
| `verdict`, `conclusion`, `pass`, `cause` | The result shown on the pull request. `not-set-up` has `conclusion: "neutral"` and `pass: false`, never a pass. `causeDetail` keeps the CLI's or preview's original text. |
| `preview` | For `not-set-up`, `{ verdict, conclusion, headline, cause, contractVerified }` describing the automatic setup preview (which may be a failure); `null` when no preview ran. The preview is never a pass and never issues a receipt. |
| `gateVerdict` | What the CLI said before the action's own checks. It can be `clean` while `verdict` is not. |
| `repository`, `pullRequest`, `commit` | `commit.tested` is what ran; `commit.baseTip` is the current base branch tip whose contract decided whether the repository is set up; `commit.base` is the gate comparison base. On GitHub's default checkout `commit.tested` is a merge commit, not the pull request head. |
| `contract.origin`, `contract.expectationsDeclaredAt` | Who declared the outcomes, and on which commit. |
| `contract.expectations[]` | Each expected count with its source. |
| `contract.changedInPullRequest[]` | Every contract field the pull request itself changed (named by path), except `repo.commit`, `verification`, `gaps`, `gapResolution` and an added episode. |
| `contract.comparedWithBase` | The base commit and contract hash the pull request's contract was compared with, `{ commit, sha256: null }` when the base had no contract, or `null` when there was no base to compare with. |
| `counts`, `coverage` | Totals, and workflows found, exercised and missed. `null` means not measured, which is the case for a committed contract. |
| `receipt.document` | The unmodified proof receipt, or `null` for `not-set-up`. `receipt.recordsCause` is false when the receipt records only that the gate was blocked. |
| `withheldReceipt` | Set when the CLI wrote a passing receipt that the action did not accept. Not set for `not-set-up`, which never issues one. |
| `replay` | Commit, files and command to run it again; `null` when no receipt was issued. |

### Replay a receipt

```bash
git clone <repository> replay && cd replay
git checkout <commit.tested>
cp -R <agenttwin-evidence>/.agenttwin .
npx agenttwin@<replay.agenttwinVersion> check-receipt <receipt.path> --replay
```

Use a full clone, since the base commit must be present. `valid` means the verdict was reproduced. A receipt's hash shows it was not altered by accident. Anyone can write a new receipt with a matching hash, and a signature proves nothing about who signed it unless you compare the key with one you already trust. The replay is the evidence. `not-set-up` has no receipt to replay.

## What a pass does not mean

- A `not-set-up` result is not a pass and does not mean the pull request satisfied agreed outcomes: it was not tested against any, and no proof receipt was issued.
- It covers the outcomes listed under "What counts as correct" and nothing else.
- Twins stand in for services. The receipt lists each twin and its fidelity.
- With a committed and verified contract, the gate does not work out whether the changed code is covered by it.
- A pull request cannot change what counts as correct. Editing any contract field other than `repo.commit`, `verification`, `gaps` and `gapResolution` (an expected outcome, a test input, an entry point, `faultHandling`, `boot`, `repo.app`, `env`, `setup`, `ports`, removing an episode, dropping a fault) or deleting the contract is `could-not-verify` (or `blocked` when deleted), named in the summary, even when the contract was re-verified in the pull request. Adding an episode is allowed. Change the contract in an earlier reviewed change.
- Pull request code runs on the same runner, as the same user, as the gate. Code written to attack the gate itself, rather than to look correct, is not defended against.
- A pull request can edit the workflow file. Protect `.github/workflows` with a code owner or an organization-required workflow.

## Test it locally

The end-to-end check needs the source CLI (`version: source`) from an `AgentTwin/AgentTwin` checkout. From that checkout, with this repository's action files in `.github/actions/agenttwin-check/`:

```bash
npm --prefix packages/cli ci --ignore-scripts
node packages/twins/scripts/build.mjs
node --test .github/actions/agenttwin-check/pr-flow.e2e.mjs
```

This opens pull requests against a small orders API in a temp folder: pull requests before a contract is merged show `not-set-up` neutral previews (including failures), a first generated contract is offered in `agenttwin-evidence`, and once a contract is committed, pull requests are judged as before: one that answers 201 without saving, one that saves twice, one that is fixed, one that deletes the contract and one that raises the expected count. It runs the steps in the real `action.yml` with the CLI from this checkout and replays a passing receipt from a fresh clone after the contract is committed. The coding agent is scripted, GitHub's API is stubbed, and nothing runs on GitHub. The app's own tests pass on the change that never saves the order.
