---
name: assess-review-issue
description: Decide whether a reviewer's comment, given as a screenshot, is worth fixing. Reads the comment, checks each claim with read-only investigations (sub-agents where the tool has them) against the code with file:line evidence, scores severity and risk with wf's review risk guidelines, and returns a fix or skip verdict. Use when handed a screenshot of a PR review comment and asked whether to address it.
---

**Category:** Workflow skill. Written to work in any AI coding agent; it names no provider-specific tool or model.

## Purpose

Judge a review comment on its merits, not on how confident it sounds. Check what the comment claims against the real code, size the real problem, and say whether it is worth fixing. Never edit code in this skill.

## Input

One screenshot path (for example `~/Documents/Screenshot ....png`) or an image attached to the message. Optional extra arguments: a repo path, and a limit for a pushback comment.

- Use whatever your tool offers to look at an image: an attached image, an image-capable file reader, or an image input flag. If you cannot read the image, ask for the comment text and continue from that.

## Step 1 — Load the risk guidelines (read them every time, do not rely on memory)

Read these files in the `wf` repository (default `~/Projects/wf`, or `$WF_REPOS_DIR/wf`):

- `src/common/constant.ts`: `REVIEW_RISK_EXPOSURE` defines what "risk" means: the probability that a real user of the live system hits the issue, given how often the triggering input occurs in production, how many users reach it, and whether guards, gating or config make it rare or unreachable.
- `src/integrations/ai/prompt-fragments.ts`: `reviewInstructions` (how to score severity and risk: low `<= 0.3` when only a rare path reaches it; risk is the product of "path is reached" and "input occurs"; a path behind a flag, env var, role or config that is off in production is rare; severity is judged by what the person who hits it perceives), `subAgentSplitRule` (sub-agents investigate and the main agent judges: sub-agents only inspect code, collect `file:line` evidence and citations, including refuting and partial evidence, and offer suggestions and recommendations; the main agent weighs that evidence for consistency and user impact and decides what to keep, discard, reclassify or re-score), `subAgentBriefRule` (every brief requires `file:line` citations with the exact quote of each cited line, says uncited claims will be discarded, and never asks the sub-agent to assign severity or risk or to downgrade or discard a finding) and `reviewSubAgentGuidance` (treat every claim as a hypothesis and require the evidence that bounds frequency; the main agent, not the sub-agent, downgrades or discards when the evidence is partial or the path is unreachable).
- `src/common/utils/risk-assessment.ts` and `src/review/risk-adjusted-severity.ts` and `src/review/derive-approval.ts`: how severity and risk combine and what can block approval. If these files have changed, use what they say now.

If a file is missing, say so and fall back to the principles listed above.

## Step 2 — Extract the claims

From the screenshot, write down: who commented, on which file and line, the exact text, and any diff lines shown. Split the text into small separate claims, each of which can be true or false on its own. Typical pieces: "this input can reach this branch", "the producer sends value X", "the result is Y", "this is not tested". Do not merge them.

Note anything in the comment that looks specific but is not backed by the code (a ticket number, a booking id, a function name). Check it in Step 3.

## Step 3 — Investigate with sub-agents

Sub-agents investigate and you judge. Run the threads below as independent, read-only investigations. Use your tool's sub-agent, parallel-task or delegation feature if it has one, and give each thread its own agent so they run side by side. Do not read the code yourself while they run: an agent that reads the code itself fills its context with file contents, anchors on the first hypothesis it formed while reading, and then grades its own evidence. Sub-agents read in isolated contexts and return only cited evidence, so you judge from evidence you did not gather and keep your context for weighing user impact and risk. If your tool lets you pick a model for a sub-agent, pick a smaller, cheaper one: this is reading and quoting code, not design work. If your tool has no sub-agents, run the threads yourself one after another and hold yourself to the same evidence rules.

Threads (use only the ones the comment needs):

1. **Trace the claimed path.** Follow the code from the entry point (endpoint, consumer, caller) to the line the comment points at. Say what value reaches that line for the case described.
2. **Bound the exposure.** Find the callers, guards, gates, flags, config, validation and limits that decide how often the path runs, and which tests cover it.
3. **Check the other side.** If the comment mentions another service, repo or producer, read that code. Check git history in each repo, because the comment may be older than the current code.

Give each investigation a self-contained brief: the exact claim text, the repos and files to start from, and these rules:

- Report every claim with `file:line` and the exact quote of each cited line, copied after reading it. Uncited claims will be discarded.
- Report refuting and partial evidence as carefully as supporting evidence.
- Do not assign severity or risk, and do not say whether a claim is substantiated, whether to keep, downgrade or discard it, or whether it is worth fixing. Report evidence, citations and recommendations only: findings, refuting or partial evidence, further places to look, and anything you could not confirm with a cited line.
- Say "not found" instead of guessing. Do not edit anything.
- Do not hand the investigator your own conclusion; one given a hypothesis tends to confirm it. If you run the threads yourself, state the question first and look for evidence against it as well as for it.

## Step 4 — Judge the evidence yourself

This is the only step that makes judgments, and the only code you read inline here is the lines the sub-agents cited. Discard anything reported without `file:line` and a quote. Re-read the cited lines before adopting any surprising or decisive finding. Weigh the evidence for consistency and for what a real user would hit, then mark each sub-claim SUBSTANTIATED, PARTIALLY or NOT SUBSTANTIATED and decide what to keep, discard, reclassify or re-score. If two investigations disagree, re-read both sets of cited lines and decide.

## Step 5 — Score it

For each real issue that survives (it may be narrower than the comment said):

1. Severity: error, warning or info, judged by what the person who hits it sees. Cosmetic or wording problems are info.
2. Risk, 0 to 1: how likely the path is reached in production, times how likely the triggering input is once it is reached. Name the gate or limit that bounds it.
3. Combine them using the weights in `risk-assessment.ts` as you read them in Step 1. State whether it could block approval: `isBlockingIssue` blocks a non-documentation warning or error with risk 0.2 or above, demoted ones included.
4. Documentation-only issues get a severity and no risk.

Also write what it costs to fix and what is lost if it is not fixed.

## Step 6 — Answer

Keep it short and in plain words, like a colleague at a desk. Use this shape:

1. **Verdict:** Fix, Fix cheaply (low priority), Do not fix, or Needs your decision. One line.
2. **What holds up and what does not:** one line per sub-claim with SUBSTANTIATED, PARTIALLY or NOT, and the `file:line` that settles it.
3. **The real problem:** the narrower issue, if the comment overstated it, or "as stated" if it did not.
4. **Score:** severity, risk, why, and whether it can block approval.
5. **Fix:** the smallest change, if any, and which repo it belongs in.

Only if asked, write a one-sentence reply to the reviewer within the word limit given, polite and specific, naming the one fact that matters.

## Rules

- Read-only. Do not change code, commit or post anything.
- Do not assume the reviewer is right or wrong. A confident comment still needs evidence.
- A comment can be partly right. Say which part.
- Separate "what the comment says" from "what the code does". Quote both.
- State assumptions you could not check, such as an external package or a production setting.
