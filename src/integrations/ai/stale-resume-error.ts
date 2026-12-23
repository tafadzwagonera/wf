const resumeSessionReferencePattern = /\b(?:session(?:[_ ]?id)?|conversation|thread|previous response)\b/i;
const resumeSessionInvalidPattern = /\b(?:invalid|unknown|expired|stale|missing|not found|does not exist)\b/i;

export const isStaleResumeError = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : String(error);
  return (resumeSessionReferencePattern.test(message) && resumeSessionInvalidPattern.test(message))
    || /\bno\s+(?:conversation|thread|session)\s+found\b/i.test(message);
};
