## Debugging CLI Commands
When debugging `wf` commands, verify:
1. `LOG_LEVEL` is valid (config: `log.level`)
2. The active provider's API key is set: `ANTHROPIC_API_KEY` (default), `OPENAI_API_KEY`, or `GEMINI_API_KEY` — controlled by `ai[].provider` and per-stage overrides in `stages.<command>.provider`
3. Command routing follows the NestJS pattern
4. When steps or enforced checks are unfinished, `wf issue:implement` and `wf issue` print a warning and append it to `agent-<date>.log` (context `implement-completion`) without failing, and a phased run carries on to the next phase; a phase backend that returns no implementation still exits non-zero with the phase name and a resume command with `-r <repo>`, and re-running repeats earlier phases

Reference: `src/commands/issue-plan.command.ts`
