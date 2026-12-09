/**
 * JSON formatting rules appended to every prompt that requests JSON output.
 * Prevents literal-newline errors that make AI responses unparseable.
 */
export const JSON_OUTPUT_RULES = `Minify the JSON: no whitespace or newlines outside string values.
A literal line break inside a string value makes the whole response unparseable, so write \\n instead.

INVALID — literal newline inside a string value:
{"summary": "Fix the
context file"}

VALID:
{"summary": "Fix the context file"}` as const;
