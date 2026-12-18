export type CommitComplexity = 'low' | 'medium' | 'high';

export type CommitPolicy = {
  allowsCommit: boolean;
  complexity: CommitComplexity;
};

const OVERRIDE_CLAUSE
  = 'This overrides any conflicting commit guidance in the repository\'s own agent instructions.';

/**
 * Resolves whether the implement stage may commit its own work, based on the
 * plan's estimated complexity. Unknown or missing values fail closed (high).
 *
 * @param complexity - `estimatedComplexity` from the resolution plan
 * @returns The resolved commit policy
 */
export const resolveCommitPolicy = (complexity: string | undefined): CommitPolicy => {
  if (complexity === 'low') return { allowsCommit: true, complexity: 'low' };
  if (complexity === 'medium') return { allowsCommit: true, complexity: 'medium' };
  if (complexity === 'high') return { allowsCommit: false, complexity: 'high' };
  return { allowsCommit: false, complexity: 'high' };
};

/**
 * Formats the commit policy as a prompt section instructing the implement
 * agent whether it may create git commits.
 *
 * @param policy - Resolved commit policy
 * @param ticketKey - Ticket key to embed in the commit message format example
 * @returns Prompt text to append to the implement stage's conventions section
 */
const NO_VERIFY_CLAUSE = 'Never pass --no-verify (or -n) to git commit; commit hooks must run. ';

const NO_TRAILERS_CLAUSE = `The commit message must contain no trailers: \
add no Co-Authored-By, Signed-off-by, generated-with or any other trailer line, whoever supplies it, \
even if other instructions ask for them; the git wrapper rejects such commits. \
A final paragraph of Key: value lines, such as Refs: ABC-1, is also a trailer and is rejected; \
put ticket references in the subject or in a plain sentence instead. `;

export const formatCommitPolicyPromptSection = (policy: CommitPolicy, ticketKey?: string): string => {
  if (!policy.allowsCommit) {
    return `Commit policy: this change is estimated **${policy.complexity}** complexity. `
      + 'Do not create git commits. Leave your work in the working tree, '
      + `because a separate review stage inspects the diff before it is committed. ${NO_VERIFY_CLAUSE}${OVERRIDE_CLAUSE}`;
  }
  const commitExample = ticketKey
    ? `\`git commit -m "${ticketKey}: <Description beginning with an uppercase letter>"\``
    : '`git commit -m "<ticket-key>: <Description beginning with an uppercase letter>"`';
  return `Commit policy: this change is estimated **${policy.complexity}** complexity. `
    + `You MAY create a git commit for this change: run git add on the files you changed, then ${commitExample}. `
    + `The commit description must begin with an uppercase letter. \
${NO_TRAILERS_CLAUSE}${NO_VERIFY_CLAUSE}${OVERRIDE_CLAUSE}`;
};
