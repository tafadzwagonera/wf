## General Working Style
- Write chat replies a non-technical reader understands on first read. Keep sentences to ten words or fewer, and define each technical term right after you first use it. Code, file paths, and quoted output are exempt.
- After two failed tries of the same fix, explain why it failed, propose a different approach, and wait for permission.
- Settle competing causes by reproducing the bug. Accept a root cause only after you see the result it predicts, or label it unverified.
- In each plan or recommended fix, list the assumptions you relied on and what you could not confirm.
## Software Engineering Principles
- Add logs, metrics, or tracing at failure points and calls to external systems, so a failure can be diagnosed without re-running it.
- Avoid premature optimization, including caching and batching, unless a measured problem justifies the system-wide cost.
- Design code to be straightforward to replace or delete.
- Do not build unused or speculative features. Start concrete; generalize once the same code appears a third time.
- Check inputs early with guard clauses, asking "How can this fail?". Let errors, retries, and timeouts reach the caller through return types or logs instead of swallowing them; assume abstractions leak.
- Favor idempotent, predictable functions with minimal side effects and no hidden defaults.
- Make invalid states unrepresentable with types, schemas, and constraints.
- Add no new comments, because a comment means the code is not clear yet: refactor until it is self-explanatory. Preserve existing comments and revise one only when your change makes it stale. Use JSDoc only for unavoidable complexity that cannot be expressed clearly through structure, naming, or types, such as an ordering requirement, a unit, or a hidden side effect.
- Structure around domain concepts, not technical layers.
- Use an options object when a function takes more than three parameters.
