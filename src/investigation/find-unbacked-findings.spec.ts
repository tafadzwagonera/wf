import * as fs from 'node:fs';
import * as path from 'node:path';

import { createTempDir } from '../common/testing/temp-dir';
import { findUnbackedFindings } from './find-unbacked-findings';
import type { BackableFinding, InvestigationReport, ReportVerdict } from './investigation.types';

const createReport = (id: string, verdict: ReportVerdict): InvestigationReport => ({
  id,
  claimId: 'C1',
  verdict,
  summary: 's',
  evidence: [],
});

const reports = [createReport('R1', 'confirmed'), createReport('R2', 'refuted')];

const violation = (index: number, description: string) => ({
  ruleId: 'report-backing',
  message: `finding ${index}: ${description} is not backed by an investigation report or a verifiable quote`,
});

describe('findUnbackedFindings', () => {
  let repoDir: string;

  beforeAll(() => {
    repoDir = createTempDir('find-unbacked');
    fs.writeFileSync(path.join(repoDir, 'a.ts'), 'one\ntwo\nthree\n');
  });

  const run = (findings: BackableFinding[]) => findUnbackedFindings({ findings, reports, repoDir });

  it('accepts a note citing a confirmed report', () => {
    expect(run([{ description: 'd', evidence: [{ file: 'x', line: 1, note: 'see [R1]' }] }])).toEqual([]);
  });

  it('flags a note citing an unknown report', () => {
    expect(run([{ description: 'd', evidence: [{ file: 'x', line: 1, note: 'see [R9]' }] }])).toEqual([
      violation(1, 'd'),
    ]);
  });

  it('flags a note citing a refuted report', () => {
    expect(run([{ description: 'd', evidence: [{ file: 'x', line: 1, note: 'see [R2]' }] }])).toEqual([
      violation(1, 'd'),
    ]);
  });

  it.each(['[plan-quality] something', 'Unverified assumption: something'])('exempts %s', description => {
    expect(run([{ description }])).toEqual([]);
  });

  it('accepts a verifiable file, line and quote without a marker', () => {
    expect(run([{ description: 'd', evidence: [{ file: 'a.ts', line: 2, quote: 'two' }] }])).toEqual([]);
  });

  it('flags evidence with neither a marker nor a verifiable quote', () => {
    expect(run([{ description: 'd', evidence: [{ file: 'a.ts', line: 2, quote: 'nope', note: 'plain' }] }])).toEqual([
      violation(1, 'd'),
    ]);
  });

  it('flags a finding without evidence', () => {
    expect(run([{ description: 'd' }])).toEqual([violation(1, 'd')]);
  });

  it('returns violations in finding order', () => {
    const findings: BackableFinding[] = [
      { description: 'first' },
      { description: 'ok', evidence: [{ file: 'x', line: 1, note: '[R1]' }] },
      { description: 'third' },
    ];
    expect(run(findings)).toEqual([violation(1, 'first'), violation(3, 'third')]);
  });
});
