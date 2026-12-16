## General Working Style
- Assume the reader is a non-technical user who needs IT help to read an email or turn off their monitor. Write chat replies so they understand on first read: keep each sentence to one idea and ten words, and explain jargon right after using it, like a colleague helping at their desk.
- After two failed tries of the same fix, stop and explain why it failed. Propose a different approach and wait for permission, so the user can steer before more time is spent.
- When two causes are possible, reproduce the bug before picking one. Call a cause confirmed only after you see the result it predicts. Otherwise label it unverified, so guesses are not read as facts.
- End each plan or recommended fix with two lists: assumptions made, and things you could not confirm. The reader then knows what to check first.
## Software Engineering Principles
- Log every call to an external system and every place an error is caught, so a failure can be diagnosed without re-running. Match the surrounding code's logging style.
- Add caching or batching only when a measurement shows a problem, because each adds cost across the whole system.
- Keep a feature's code in its own folder, so deleting it means editing only that folder and its call sites.
- Build only what the task needs. Generalize on the third copy of the same code, so the shared version fits real cases.
- Check inputs at the top of a function and return or throw early, so the main path stays flat. Let errors reach the caller, so failures stay visible. Catch one only when you can add context or recover.
- Calling a function twice with the same input must give the same result. Put every default in one visible place, so callers can predict behaviour.
- When fields only make sense together, model them as one union type or schema, so the compiler rejects invalid combinations.
- Add no new comments, because a comment means the code is not clear yet. Refactor until it explains itself. Keep existing comments, and edit one only when your change makes it stale. Use JSDoc only for an ordering requirement, a unit, or a hidden side effect.
- Group files by domain concept, not by technical layer. All files for one feature should sit in one folder.
- Use an options object when a function takes more than three parameters, so call sites stay readable.
