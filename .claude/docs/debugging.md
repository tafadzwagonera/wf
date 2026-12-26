## Debugging CLI Commands
When debugging `wf` commands, verify:
1. `LOG_LEVEL` is valid (config: `log.level`)
2. The active provider's API key is set: `ANTHROPIC_API_KEY` (default), `OPENAI_API_KEY`, or `GEMINI_API_KEY` — controlled by `ai[].provider` and per-stage overrides in `stages.<command>.provider`
3. Command routing follows the NestJS pattern
4. When steps or enforced checks are unfinished, `wf issue:implement` and `wf issue` print a warning and append it to `agent-<date>.log` (context `implement-completion`) without failing, and a phased run carries on to the next phase; re-running repeats earlier phases unless they are already satisfied; `implement.phase.skipped reason=already-satisfied label=<label>` (context `implement-phase`) means a later non-final phase was skipped because its files were changed since the start of the last phase that actually ran (committed or not) and step-fidelity checked at least one claim per step with no findings or failures; a skipped phase keeps that start point, so work an earlier phase did counts toward later phases; the final phase always runs; `implement.phase.not-satisfied label=<label> reason=<unchanged-files|step-findings|unchecked-steps|fidelity-failures> checkedSteps=<n>` explains why a later phase ran; example: `implement.phase.not-satisfied label=Phase reason=unchanged-files checkedSteps=0`; `implement.phase.satisfaction-check-failed` means the check threw and the agent ran the phase.

Reference: `src/plan/issue-plan.command.ts`
