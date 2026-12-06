/**
 * Manual smoke test: skill-gate.sh requires ux for .css/.html/.htm/.vue/.jsx/.tsx edits and nothing else
 *
 * Run: nr test:manual skill-gate-ux-gate.smoke
 *
 * Verifies:
 *   1. each of .css, .html, .htm, .vue, .jsx and .tsx is denied with a reason naming ux
 *   2. .ts, .py, .md and .json reasons (if any) never name ux
 *   3. after ux is marked, .css, .html and .htm edits pass silently
 *   4. a .tsx edit is still denied after marking only ux, naming react
 *   5. /private/tmp paths and WF_MANAGED_SESSION=1 bypass the gate
 */
import { colors } from './support/colors';
import { createReporter, summarise } from './support/reporter';
import { createFakeHome as createMockHome, removeFakeHome } from './support/skills-sync-harness';
import { editCheckInput, isSilentPass, runGate, skillMarkInput } from './support/skill-gate-harness';

const { counts, pass, fail } = createReporter();
const assert = (label: string, condition: boolean, detail?: string): void =>
  condition ? pass(label) : fail(label, detail);

const SESSION_ID = 'smoke-ux-session';
const UX_SKILL = 'ux';
const gatedFiles = ['a.css', 'a.html', 'a.htm', 'a.vue', 'a.jsx', 'a.tsx'];
const ungatedFiles = ['a.ts', 'a.py', 'a.md', 'a.json'];
const styleAndMarkupFiles = ['a.css', 'a.html', 'a.htm'];

const denyReason = (stdout: string): string | undefined => {
  try {
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string };
    };
    return parsed.hookSpecificOutput?.permissionDecision === 'deny'
      ? parsed.hookSpecificOutput.permissionDecisionReason
      : undefined;
  } catch {
    return undefined;
  }
};

const checkEdit = (gateEnv: NodeJS.ProcessEnv, file: string, sessionId = SESSION_ID) =>
  runGate('check', { input: editCheckInput(sessionId, `/x/src/${file}`), env: gateEnv });

const checkGatedFilesDenied = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(colors.bold('Test 1: gated extensions need ux'));
  for (const file of gatedFiles) {
    const reason = denyReason(checkEdit(gateEnv, file, 'unmarked-session').stdout);
    assert(`${file} edit is denied naming ux`, (reason ?? '').includes(UX_SKILL), reason);
  }
};

const checkUngatedFilesNeverNameUx = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(colors.bold('\nTest 2: other extensions never name ux'));
  for (const file of ungatedFiles) {
    const reason = denyReason(checkEdit(gateEnv, file, 'unmarked-session').stdout) ?? '';
    assert(`${file} reason never names ux`, !reason.includes(UX_SKILL), reason);
  }
};

const checkMarkingUxUnlocksStyleAndMarkup = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(colors.bold('\nTest 3: marking ux unlocks .css, .html and .htm'));
  runGate('mark', { input: skillMarkInput(SESSION_ID, UX_SKILL), env: gateEnv });
  for (const file of styleAndMarkupFiles) {
    const result = checkEdit(gateEnv, file);
    assert(`${file} edit passes silently`, isSilentPass(result), result.stdout + result.stderr);
  }
  const reason = denyReason(checkEdit(gateEnv, 'a.tsx').stdout) ?? '';
  assert('.tsx is still denied naming react', reason.includes('react'), reason);
  assert('.tsx denial no longer names ux', !reason.includes(UX_SKILL), reason);
};

const checkBypasses = (gateEnv: NodeJS.ProcessEnv): void => {
  console.log(colors.bold('\nTest 4: bypasses'));
  const temp = runGate('check', {
    input: editCheckInput('unmarked-session', '/private/tmp/x/a.css'),
    env: gateEnv,
  });
  assert('/private/tmp .css passes silently', isSilentPass(temp), temp.stdout + temp.stderr);
  const managed = runGate('check', {
    input: editCheckInput('unmarked-session', '/x/src/a.css'),
    env: { ...gateEnv, WF_MANAGED_SESSION: '1' },
  });
  assert('WF_MANAGED_SESSION=1 passes silently', isSilentPass(managed), managed.stdout + managed.stderr);
};

const main = (): void => {
  console.log(colors.bold(colors.cyan('\n  skill-gate ux gate smoke test\n')));
  const home = createMockHome();
  const gateEnv = { HOME: home, WF_MANAGED_SESSION: '' };
  try {
    checkGatedFilesDenied(gateEnv);
    checkUngatedFilesNeverNameUx(gateEnv);
    checkMarkingUxUnlocksStyleAndMarkup(gateEnv);
    checkBypasses(gateEnv);
  } finally {
    removeFakeHome(home);
  }
  summarise(counts);
};

main();
