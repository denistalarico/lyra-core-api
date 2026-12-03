/**
 * 2026-12-03 — how a decision line names what was decided:
 * "[data · ]Tema (versão N)". The stored label is the compact `r1`/`v1`;
 * people read "versão 1".
 */
export function approvalVersionText(label: string | null | undefined): string {
  const match = /^\s*[rv]\s*(\d+)\s*$/i.exec(label ?? '');
  if (match) return `versão ${match[1]}`;
  return (label ?? '').trim();
}

/** `YYYY-MM-DD` → `DD/MM/YYYY`; anything else is dropped. */
export function approvalPlannedDateText(
  plannedDate: string | null | undefined,
): string | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})/.exec(plannedDate ?? '');
  return match ? `${match[3]}/${match[2]}/${match[1]}` : null;
}

export function approvalDecisionSubject(
  approval: { title: string; subjectVersionLabel: string | null },
  plannedDate?: string | null,
): string {
  const date = approvalPlannedDateText(plannedDate);
  const version = approvalVersionText(approval.subjectVersionLabel);
  return `${date ? `${date} · ` : ''}${approval.title}${version ? ` (${version})` : ''}`;
}
