## General Working Style
- Write chat replies a non-technical reader understands on first read. Keep sentences to ten words or fewer, and define each technical term right after you first use it. Code, file paths, and quoted output are exempt.
- After two failed tries of the same fix, stop and explain why it failed. Propose a different approach and wait for permission, so the user can steer before more time is spent.
- When two causes are possible, reproduce the bug before picking one. Call a cause confirmed only after you see the result it predicts. Otherwise label it unverified, so guesses are not read as facts.
- End each plan or recommended fix with two lists: assumptions made, and things you could not confirm. Check each item against the code or with a command until it is confirmed, disproved, or only the user can answer it. Fold the first two outcomes into the plan and list only the third, so the reader knows what to check first.
## Software Engineering Principles
- Log every call to an external system and every place an error is caught, so a failure can be diagnosed without re-running. Match the surrounding code's logging style.
- Add caching or batching only when a measurement shows a problem, because each adds cost across the whole system.
- Keep a feature's code in its own folder, so deleting it means editing only that folder and its call sites.
- Build only what the task needs. Generalize on the third copy of the same code, so the shared version fits real cases.
- Check inputs at the top of a function and return or throw early, so the main path stays flat. Let errors reach the caller, so failures stay visible. Catch one only when you can add context or recover.
- Throw an exception only for causes outside the app's control, such as a misconfigured setting, invalid user input or an unavailable service, so every exception points to something to fix outside the code. When fixing the code would remove the failure, fix the code or model the state as a type or return value instead of throwing. Match the surrounding code when a framework requires a throw.
- Calling a function twice with the same input must give the same result. Put every default in one visible place, so callers can predict behaviour.
- When fields only make sense together, model them as one union type or schema, so the compiler rejects invalid combinations.
- Add no new comments, because a comment means the code is not clear yet. Refactor until it explains itself. Keep existing comments, and edit one only when your change makes it stale. Use JSDoc only for an ordering requirement, a unit, a hidden side effect, or why a cap, limit or threshold constant has its value (say "unmeasured default" when the reason is unknown), so a later reader knows whether it is safe to change.
- Group files by domain concept, not by technical layer. All files for one feature should sit in one folder.
- Use an options object when a function takes more than three parameters, so call sites stay readable.
