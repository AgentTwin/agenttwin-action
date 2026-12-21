# AgentTwin (container)

Scans and tests a repository with AgentTwin inside its container image, with no Node.js or npm token on the runner.
Self-contained composite action (uses `report.mjs` in this folder).

```yaml
name: AgentTwin
on: pull_request
permissions:
  contents: read
jobs:
  check:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: AgentTwin/agenttwin-action/agenttwin-run@v1
        with:
          image: ghcr.io/agenttwin/agenttwin:latest  # pin a tag or digest for reproducible checks
          fail-on: findings                          # or: incomplete, never
```

Inputs: `image`, `working-directory`, `args`, `fail-on`. Output: `state` (`tested`, `findings`, `partly-tested` or
`couldnt-run`). No secrets are required.
