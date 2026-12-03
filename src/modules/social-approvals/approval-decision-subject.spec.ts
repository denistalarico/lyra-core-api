import {
  approvalDecisionSubject,
  approvalVersionText,
} from './approval-decision-subject';

describe('approvalDecisionSubject', () => {
  it('reads the compact label as "versão N"', () => {
    expect(approvalVersionText('r1')).toBe('versão 1');
    expect(approvalVersionText('V12')).toBe('versão 12');
    expect(approvalVersionText('Final')).toBe('Final');
  });

  it('puts the planned date first, when there is one', () => {
    expect(
      approvalDecisionSubject({ title: 'Natal', subjectVersionLabel: 'r1' }, '2026-12-24'),
    ).toBe('24/12/2026 · Natal (versão 1)');
    expect(
      approvalDecisionSubject({ title: 'Natal', subjectVersionLabel: 'r2' }, null),
    ).toBe('Natal (versão 2)');
  });
});
