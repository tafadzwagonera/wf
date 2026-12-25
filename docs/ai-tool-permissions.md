# AI Tool Permissions

What each implement-stage backend lets the agent do, and what stops it from doing more. Which backend runs is decided in [Model Routing](model-routing.md). This page covers the implement stage only; other stages set their own permission modes.

## Summary

| Backend | Run mode | Shell commands the agent may run | Move a file | Delete a file | What bounds writes |
|---|---|---|---|---|---|
| `claude-cli` | `--permission-mode dontAsk` | `mkdir *`, `mv *`, each verification command (exact text), read-only commands | `mv *` rule | none | Claude Code rule matcher |
| `anthropic-agent` | `bypassPermissions` plus a wf hook | exact verification commands, plain `mv`, `mkdir -p` | `mv` through the hook | `mcp__wf__DeleteFile` tool | OS sandbox, hook |
| `openai-agent` | wf-defined tools only | exact verification commands, through `verify_command` | `move_file` tool | `delete_file` tool | path guard in each tool |
| `codex-cli` | `--sandbox workspace-write` | anything the sandbox allows | untested | untested | Codex workspace sandbox |

## Claude CLI

`buildImplementToolPolicy` in `src/integrations/ai/adapters/claude-cli.adapter.ts` builds the `--allowedTools` list:

```
Read, Write, Edit, Glob, Grep, Skill,
Bash(mkdir *),
Bash(mv *),
Bash(<verification command>)    one entry per verification script
```

The run uses `dontAsk` mode, so anything not on the list is denied instead of prompted.

- A chained command passes only if every part is allowed. `mkdir -p a && mv x a/x` passes. `mv x y; touch z` is denied because `touch` is not listed.
- A verification entry matches its exact text. `yarn test; echo $?` is denied even though `yarn test` is listed.
- Read-only commands such as `grep` and `ls` ran without a rule when tested.
- `mv -f` was denied when tested. Use plain `mv <source> <destination>`.
- `mv` can overwrite an existing destination. `Write` can already do the same.
- There is no delete tool, and `rm` is not on the list. This backend cannot delete a file.

## Anthropic Agent SDK

`buildSdkOptions` in `src/integrations/ai/adapters/anthropic-agent.adapter.ts` sets `bypassPermissions`, so the permission list does not restrict tools. Two other layers do:

- **Hook.** `buildBashAllowlistHook` runs before every Bash call. It allows a command only if it is an exact verification command, or if `isPlainMoveCommand` accepts it: `mv <source> <destination>` or `mkdir -p <path>`, optionally joined by ` && `. Flags, quotes, redirects, globs, `$(...)` and other shell characters are rejected. Any other command is denied and the run is interrupted.
- **Sandbox.** `buildSandboxConfig` limits writes to the repository. Commands outside the sandbox are refused, and the run fails if the sandbox is unavailable.

Delete goes through the `mcp__wf__DeleteFile` tool, which refuses paths outside the repository and refuses directories.

## OpenAI Agents SDK

The agent has no shell. `createAllTools` in `src/integrations/ai/adapters/openai-agent.adapter.ts` provides:

`read_file`, `write_file`, `edit_file`, `delete_file`, `move_file`, `search_files`, `find_files`, `verify_command`

- `verify_command` runs a command only if its text exactly matches a verification script.
- `move_file(from, to)` refuses a missing source, refuses an existing destination, and refuses any path outside the repository, including through a symlink. It creates missing destination folders.

## Codex CLI

`codex-cli.adapter.ts` passes `permissionMode: 'full-auto'`, which `codex-cli-runner.ts` turns into `--sandbox workspace-write`. The Codex docs say this lets the agent edit files and run commands inside the workspace, with `.git/` and a few other folders read-only. wf adds no command list.

This has not been tested with `mkdir` or `mv`. A TODO in `buildStreamContext` records the check.

## When a command is denied

- The terminal shows `Verification running: <command>` and then `Verification failed: <command>`.
- The log file records `bash.denied command=<command> reason=<text>` at WARN level for the Claude CLI. Without this line a denial is invisible in the log, because agent lines are screen-only.
- A "Bash was denied" report from the agent is dropped as `plan-problem.dropped reason=bash-denied`, and the run continues. The enforced verification commands still run from wf itself, so a denial costs the agent its self-check, not the final check.

## Writing plans that fit these permissions

- Relocate files with `mkdir -p <dir> && mv <source> <destination>`, not `git mv`. Git commands that write to `.git` are blocked.
- Keep each shell step to those two commands. Do not rely on `sed -i`, `cp`, `rm` or `touch`.
- Use `Edit` for content changes, such as rewriting import paths.
- Put checks in the plan's verification commands, which run exactly as written.

## Changing permissions

- Add a rule only for a command the agent needs and cannot replace with a file tool.
- A wide rule such as `Bash(sed *)` allows any in-place edit of any repository file, so prefer a file tool.
- Update the specs next to each adapter: the allowed-tools list in `claude-cli.adapter.spec.ts`, the hook cases in `anthropic-agent.adapter.spec.ts`, and the `move_file` cases in `openai-agent.adapter.spec.ts`.
- Test a new rule with the real CLI, not only a unit test. Rule matching is done by Claude Code.
