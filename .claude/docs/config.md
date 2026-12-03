## Config Structure (`wf.config.ts`)
- `ai[]` — provider entries (anthropic, openai, google) with `default: true` to set the default
- `stages.<command>` — per-stage overrides: `provider`, `agent` (boolean), `verificationConditions`
- `stages.implement.designConformance` — optional advisory check of the implement diff against UI design screenshots; off by default, on when `enabled: true` or when `wf issue` is run with `--ui-design-screenshots` (the flag overrides `enabled`, even `false`, and keeps the other fields from this block; without the flag the config decides)
  - `enabled` (boolean, default `false`), `maxScreenshots` (positive integer, default no cap), `provider`, `model`, `backend` (`agent` | `cli` | `standard`); no other keys are accepted
  - Overrides follow `planStepVerification`, and each unset field falls back to `stages.implement` (provider, model and backend): `model` alone uses the implement stage provider, `provider` requires `model`. It does not read `planStepVerification`.
  - Backends: `standard` sends the image inline via the provider API (anthropic or openai); `cli` runs Claude CLI (anthropic) or Codex CLI (openai) with the image path in the prompt; `agent` runs the Anthropic Agent SDK with the image directory readable. `agent` with openai and any other provider are skipped with a warning.
  - Makes one sequential call per screenshot, so it costs roughly N times a single call on the resolved model.
  - Findings are printed, logged under `design-check`, and stored in the implement run file as `designConformance`. They never fail the run.
- `stages.review.verifyUi` — optional browser check of the review diff with pinned Playwright; `true | false | { serve?, scenarioTimeoutMs? }`, off unless `true`, an object or `--verify-ui`, and it runs only with `stages.review.backend: 'cli'` and an anthropic review provider (the default review backend is `agent`, so set it); other setups print one `[ui-verification]` skip line. The old `ui` key under `stages.review` fails config loading with a message naming `stages.review.verifyUi`
  - Without `serve.command` the dev server is `${pm} dev --port ${port}` (`npm run dev -- --port ${port}` for npm), where `${pm}` is the detected package manager; `serve.command` may use `${pm}` and `${port}` placeholders. A bare `{port}` is rejected with a hint to use `${port}`. `serve.port` (default 47193, also set as `PORT`) and `serve.url` (default `http://127.0.0.1:<port>`) are optional; `serve.readyTimeoutMs` (default 60000) and `scenarioTimeoutMs` (default 60000) are positive integers; no other keys are accepted
  - Adds one planning call per review, starts and stops the dev server, and stores evidence under `~/.wf/<repo>/<tracker>/<TICKET>-review-evidence/`. The single binary uses its own Playwright under `~/.wf/playwright` (installed by `wf setup:playwright` or on first use, needs node and npm on PATH; `WF_SKIP_PLAYWRIGHT_INSTALL=1` skips, `WF_NODE_PATH` picks the node). The npm install needs `yarn playwright:install` once. See `docs/ui-verification.md`.
- `atlassian`, `slack`, `git`, `branching`, `state`, `log`, `app`, `workflows`, `output`

## Environment variables
- `WF_HOME` — absolute path relocating the artifact, log, and state tree (default `~/.wf`). A relative value is silently ignored.
- `WF_REPOS_DIR` — absolute path to the directory containing your repository checkouts, used to resolve `-r/--repos` tokens from any cwd. When set, it is the only base probed; default probing is disabled.
  - Unset: bases `$HOME/Apps`, `$HOME/Projects`, `$HOME/apps`, `$HOME/projects` are probed in order, derived from `os.homedir()` and never from `WF_HOME`.
  - Relative value: ignored with a one-time warning; the defaults apply.
  - No tilde expansion: the shell expands `~` before wf sees the value.
  - On macOS's case-insensitive APFS the lowercase defaults alias the capitalised ones; they only matter on Linux.
  - Also decides the anchor repo for `issue`, `issue:implement` and `issue:plan`: cwd as a direct child of a base is the anchor (`-r` optional); deeper than that throws `ConfigurationError` for every command, with or without `-r`; outside, the first `-r` repo is confirmed. Prompt and warning run before config init, so they log to the default `~/.wf/logs`.
