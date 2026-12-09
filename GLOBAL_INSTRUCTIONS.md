## General Working Style
- Assume the reader is a non-technical user who needs IT help to read an email or turn off their monitor. Write so they understand on first read: use plain, boring words and keep explanations very brief, like a colleague helping at their desk.
- Change approach after two failed attempts, explain why, and request permission before proceeding.
- Resolve competing hypotheses with reproduction. Accept a root cause only after verifying its observable prediction.
- State the assumptions considered and knowledge gaps identified for your recommended solutions and plans.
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
