---
name: assess-review-issue
description: Decide whether a reviewer's comment, given as a screenshot, is worth fixing. Reads the comment, checks each claim with read-only investigations (sub-agents where the tool has them) against the code with file:line evidence, scores severity and risk with wf's review risk guidelines, and returns a fix or skip verdict. Use when handed a screenshot of a PR review comment and asked whether to address it.
---

**Category:** Workflow skill. Written to work in any AI coding agent; it names no provider-specific tool or model.

## Purpose

Judge a review comment on its merits, not on how confident it sounds. Check what the comment claims against the real code, size the real problem, and say whether it is worth fixing. Never edit code, commit or post anything, so the verdict stays separate from any fix.

## Input

One screenshot path (for example `~/Documents/Screenshot ....png`) or an image attached to the message. Optional extra arguments: a repo path, and a word limit for a pushback comment.

- Use whatever your tool offers to look at an image: an attached image, an image-capable file reader, or an image input flag. If you cannot read the image, ask for the comment text and continue from that.

## Step 1 — Load the risk guidelines

Read these files in the `wf` repository (default `~/Projects/wf`, or `$WF_REPOS_DIR/wf`) on every run, because the scoring rules change and memory goes stale:

- `src/common/constant.ts`: `REVIEW_RISK_EXPOSURE` defines "risk".
- `src/integrations/ai/prompt-fragments.ts`: `reviewInstructions` defines how to score severity and risk. `subAgentSplitRule`, `subAgentBriefRule` and `reviewSubAgentGuidance` define what sub-agents do, what the main agent does, and what a brief must contain.
- `src/common/utils/risk-assessment.ts`, `src/review/risk-adjusted-severity.ts` and `src/review/derive-approval.ts`: how severity and risk combine and what blocks approval.

If a file is missing, say so and score from the definitions in the files you could read.

## Step 2 — Extract the claims

From the screenshot, write down who commented, on which file and line, the exact text, and any diff lines shown. Split the text into small claims, each true or false on its own, so each can be checked alone. Typical pieces: "this input can reach this branch", "the producer sends value X", "the result is Y", "this is not tested".

Mark anything that looks specific but is not backed by the code, such as a ticket number, a booking id or a function name, and check it in Step 3.

## Step 3 — Investigate with sub-agents

Sub-agents investigate and you judge. Run the threads below as independent, read-only investigations, one sub-agent per thread so they run side by side. Do not read the code yourself while they run: you would anchor on the first hypothesis you form and then grade your own evidence. Sub-agents read in isolated contexts and return only cited evidence, which keeps your context free for weighing user impact and risk. If your tool lets you pick a model, pick a smaller one, because reading and quoting code is not design work. If your tool has no sub-agents, run the threads yourself one after another under the same evidence rules.

Threads (use only the ones the comment needs):

1. **Trace the claimed path.** Follow the code from the entry point (endpoint, consumer, caller) to the line the comment points at. Say what value reaches that line for the case described.
2. **Bound the exposure.** Find the callers, guards, gates, flags, config, validation and limits that decide how often the path runs, and which tests cover it.
3. **Check the other side.** If the comment mentions another service, repo or producer, read that code. Check git history in each repo, because the comment may be older than the current code.

Give each investigation a self-contained brief: the exact claim text, the repos and files to start from, and these rules:

- Report every claim with `file:line` and the exact quote of each cited line, copied after reading it. Uncited claims are discarded.
- Report refuting and partial evidence as carefully as supporting evidence.
- Report evidence only: findings, further places to look, and anything you could not confirm with a cited line. Leave severity, risk and any keep, downgrade, discard or worth-fixing call to the main agent.
- Say "not found" instead of guessing, and edit nothing.

Brief the investigator with the claim, not your conclusion, because an investigator handed a hypothesis tends to confirm it. If you run the threads yourself, state the question first and look for evidence against it as well as for it.

## Step 4 — Judge the evidence yourself

This is the only step that makes judgments. The only code you read inline is the lines the sub-agents cited. Discard anything reported without `file:line` and a quote. Re-read the cited lines before adopting any surprising or decisive finding. Weigh the evidence for consistency and for what a real user would hit, then mark each sub-claim SUBSTANTIATED, PARTIALLY or NOT SUBSTANTIATED, and decide what to keep, discard, reclassify or re-score. If two investigations disagree, re-read both sets of cited lines and decide.

## Step 5 — Score it

For each real issue that survives (it may be narrower than the comment said):

1. Severity: error, warning or info, judged by what the person who hits it sees. Cosmetic or wording problems are info.
2. Risk, 0 to 1: how likely the path is reached in production, times how likely the triggering input is once it is reached. Name the gate or limit that bounds it.
3. Combine them using the weights in `risk-assessment.ts` as you read them in Step 1. State whether it could block approval, using `isBlockingIssue` as you read it there, demoted issues included.
4. Documentation-only issues get a severity and no risk.

Also write what it costs to fix and what is lost if it is not fixed.

## Step 6 — Answer

Keep each line to one idea and explain jargon right after using it, so a reader who is not technical follows it on first read. Use this shape:

1. **Verdict:** Fix, Fix cheaply (low priority), Do not fix, or Needs your decision. One line.
2. **What holds up and what does not:** one line per sub-claim with SUBSTANTIATED, PARTIALLY or NOT, and the `file:line` that settles it.
3. **The real problem:** the narrower issue, if the comment overstated it, or "as stated" if it did not.
4. **Score:** severity, risk, why, and whether it can block approval.
5. **Fix:** the smallest change, if any, and which repo it belongs in.

Only if asked, write a one-sentence reply to the reviewer within the word limit given, polite and specific, naming the one fact that matters.

## Functional Programming

Apply this when a comment is about mutation, or when your proposed fix changes data. Code that never changes its inputs is easier to reason about, because a reader sees every change at the line that makes it.

- Declare with `const`. Treat a `let` outside a `for` or `while` loop as a sign of needless reassignment, and rewrite it as a new `const`.
- Return a copy of a changed object, such as `return { ...obj, name }`, so the caller's object stays as it was.
- Build results with `filter`, `map` and `reduce`, which return new arrays, not with `push` inside a loop.
- Change arrays with methods that return a copy: `[...arr, item]`, `concat`, `slice`, `toReversed`, `toSpliced`, `toSorted` and `with(index, value)`. Avoid `push`, `splice`, `sort`, `reverse` and index assignment on shared arrays.
- Destructure to drop or replace a field, such as `const { id, ...rest } = obj`, instead of using `delete` or assigning to the object.
- Copy shallowly with `{ ...old, ...changes }` or `Object.assign({}, old, changes)`. A shallow copy shares nested objects with the original. Copy deeply with `structuredClone` when you will change a nested value.
- Compose steps as `step(1)(2)(3)` when each call takes the previous result. Treat a nest like `step3(step2(step1(x)))` as a sign to compose, because the reader then follows the steps in order.
- Keep a function's output type equal to its input type where you can, so calls chain. Move the pure part of a mixed function into its own function whose body does only what its name says, then call it from the function that has the side effect (writing a file, calling an API, logging). Side effects then sit in one place.
- Mutate when the object never leaves the function that made it, because no caller can see the change and a copy would only allocate memory. Mutate in code that runs very often, such as game loops and canvas rendering, where copies add garbage-collection (automatic memory cleanup) pauses. Match the surrounding code when unsure.

## Rules

- Do not assume the reviewer is right or wrong. A confident comment still needs evidence.
- Quote both what the comment says and what the code does, so the reader sees the gap between them.
- State assumptions you could not check, such as an external package or a production setting, because they limit how certain the verdict is.
