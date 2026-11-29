// PRIV-01 §7–§9 — the single decision planner. Pure: it receives the history,
// the current notice and the actor's authority and returns what to append (or
// nothing), or throws a stable, machine-readable error. Both the Agency
// telemetry routes and the Client Area consent route go through it, so the
// rules cannot drift between surfaces again.

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  HttpException,
  HttpStatus,
} from '@nestjs/common';
import type { PrivacyAuthority, PrivacyOperation } from './privacy-authority';
import { isNoticeLegallyEligible } from './privacy-legal-eligibility';
import type { PrivacyPurposeDefinition } from './privacy-purposes';
import {
  derivePrivacyState,
  isWithdrawnState,
  PRIVACY_REASON_CODES,
  type PrivacyDecisionRowLike,
  type PrivacyDecisionState,
} from './privacy-state';

export type PrivacyErrorCode =
  | 'privacy_purpose_unknown'
  | 'privacy_purpose_unavailable'
  | 'privacy_operation_forbidden'
  | 'privacy_operation_not_applicable'
  | 'privacy_essential_not_withdrawable'
  | 'privacy_notice_unavailable'
  | 'privacy_notice_changed'
  | 'privacy_notice_not_legally_eligible'
  | 'privacy_nothing_to_revoke'
  | 'privacy_use_revoke'
  | 'privacy_reauthorization_requires_owner'
  | 'privacy_client_decision_precedence';

const STATUS_BY_CODE: Record<PrivacyErrorCode, HttpStatus> = {
  privacy_purpose_unknown: HttpStatus.BAD_REQUEST,
  privacy_purpose_unavailable: HttpStatus.CONFLICT,
  privacy_operation_forbidden: HttpStatus.FORBIDDEN,
  privacy_operation_not_applicable: HttpStatus.BAD_REQUEST,
  privacy_essential_not_withdrawable: HttpStatus.CONFLICT,
  privacy_notice_unavailable: HttpStatus.CONFLICT,
  privacy_notice_changed: HttpStatus.CONFLICT,
  privacy_notice_not_legally_eligible: HttpStatus.CONFLICT,
  privacy_nothing_to_revoke: HttpStatus.CONFLICT,
  privacy_use_revoke: HttpStatus.CONFLICT,
  privacy_reauthorization_requires_owner: HttpStatus.FORBIDDEN,
  privacy_client_decision_precedence: HttpStatus.CONFLICT,
};

const MESSAGE_BY_CODE: Record<PrivacyErrorCode, string> = {
  privacy_purpose_unknown: 'Finalidade de privacidade desconhecida.',
  privacy_purpose_unavailable:
    'Esta finalidade não está disponível para novas autorizações.',
  privacy_operation_forbidden:
    'Você não tem autoridade para registrar esta decisão de privacidade.',
  privacy_operation_not_applicable:
    'Esta operação não se aplica a esta finalidade.',
  privacy_essential_not_withdrawable:
    'O tratamento essencial não é uma preferência opcional e não pode ser recusado ou revogado por esta via.',
  privacy_notice_unavailable: 'Não há aviso vigente para esta finalidade.',
  privacy_notice_changed:
    'O aviso mudou. Recarregue e revise a versão atual antes de decidir.',
  privacy_notice_not_legally_eligible:
    'Este aviso ainda não está liberado juridicamente. Nenhuma nova autorização pode ser registrada.',
  privacy_nothing_to_revoke: 'Não há autorização vigente para revogar.',
  privacy_use_revoke:
    'Existe uma autorização vigente; use a revogação em vez da recusa.',
  privacy_reauthorization_requires_owner:
    'Somente o Owner pode registrar uma nova autorização após recusa ou revogação.',
  privacy_client_decision_precedence:
    'A empresa recusou ou revogou esta finalidade diretamente. Somente o Owner da empresa pode autorizá-la novamente.',
};

/**
 * Builds the Nest exception for a planner refusal: a real
 * `ConflictException` / `ForbiddenException` / `BadRequestException` (so
 * existing callers and tests keep their expectations) whose body carries the
 * stable `code`.
 */
export function privacyDecisionError(code: PrivacyErrorCode): HttpException {
  const body = {
    statusCode: STATUS_BY_CODE[code],
    code,
    message: MESSAGE_BY_CODE[code],
  };
  switch (STATUS_BY_CODE[code]) {
    case HttpStatus.FORBIDDEN:
      return new ForbiddenException(body);
    case HttpStatus.BAD_REQUEST:
      return new BadRequestException(body);
    default:
      return new ConflictException(body);
  }
}

/** The PRIV-01 code carried by an exception built by `privacyDecisionError`. */
export function privacyErrorCode(error: unknown): PrivacyErrorCode | null {
  if (!(error instanceof HttpException)) return null;
  const response = error.getResponse();
  const code =
    typeof response === 'object' && response !== null
      ? (response as { code?: unknown }).code
      : null;
  return typeof code === 'string' && code in STATUS_BY_CODE
    ? (code as PrivacyErrorCode)
    : null;
}

export type PrivacyHistoryRow = PrivacyDecisionRowLike & {
  actorSurface: 'agency' | 'client_area' | 'system';
};

export type PrivacyNotice = {
  id: string;
  version: number;
  contentHash: string;
  purposeKey: string;
  legalReviewStatus: string;
};

export type PrivacyDecisionRequest = {
  purposeKey: string;
  operation: Exclude<PrivacyOperation, 'request_erasure'>;
  /** Required for `accept`: the notice the actor actually read. */
  noticeId?: string | null;
  contentHash?: string | null;
  /** Optional reason for a revocation (Agency DTO enum or `owner_revoked`). */
  reasonCode?: string | null;
};

export type PlannedPrivacyDecision =
  | { kind: 'noop'; state: PrivacyDecisionState }
  | {
      kind: 'record';
      previousState: PrivacyDecisionState;
      status: 'opted_in' | 'opted_out';
      reasonCode: string | null;
      noticeId: string | null;
      noticeVersion: number | null;
      noticeContentHash: string | null;
    };

export function planPrivacyDecision(input: {
  request: PrivacyDecisionRequest;
  purpose: PrivacyPurposeDefinition | null;
  authority: PrivacyAuthority;
  actorSurface: 'agency' | 'client_area';
  /** Newest first, for exactly this company scope and purpose. */
  history: readonly (PrivacyHistoryRow & { noticeVersion: number | null })[];
  currentNotice: PrivacyNotice | null;
  env?: Record<string, string | undefined>;
}): PlannedPrivacyDecision {
  const { request, purpose, authority, history, currentNotice } = input;
  if (!purpose) throw privacyDecisionError('privacy_purpose_unknown');
  if (!authority.operations[request.operation])
    throw privacyDecisionError('privacy_operation_forbidden');

  const state = derivePrivacyState(history, currentNotice);
  const latest = history[0] ?? null;

  if (request.operation === 'accept') {
    if (!purpose.acceptsNewAcceptance)
      throw privacyDecisionError('privacy_purpose_unavailable');
    if (!currentNotice)
      throw privacyDecisionError('privacy_notice_unavailable');
    if (
      currentNotice.purposeKey !== purpose.key ||
      request.noticeId !== currentNotice.id ||
      request.contentHash !== currentNotice.contentHash
    )
      throw privacyDecisionError('privacy_notice_changed');
    if (!isNoticeLegallyEligible(currentNotice.legalReviewStatus, input.env))
      throw privacyDecisionError('privacy_notice_not_legally_eligible');
    if (state === 'accepted') return { kind: 'noop', state };
    if (isWithdrawnState(state)) {
      // No silent reversal: re-authorizing after a refusal/revocation needs
      // full (Owner-level) authority, and an Agency never overrides a
      // withdrawal the company recorded directly in the Client Area.
      if (!authority.operations.revoke)
        throw privacyDecisionError('privacy_reauthorization_requires_owner');
      if (
        input.actorSurface === 'agency' &&
        latest?.actorSurface === 'client_area'
      )
        throw privacyDecisionError('privacy_client_decision_precedence');
    }
    return {
      kind: 'record',
      previousState: state,
      status: 'opted_in',
      reasonCode: isWithdrawnState(state)
        ? PRIVACY_REASON_CODES.reauthorized
        : state === 'requires_renewal'
          ? PRIVACY_REASON_CODES.renewed
          : null,
      noticeId: currentNotice.id,
      noticeVersion: currentNotice.version,
      noticeContentHash: currentNotice.contentHash,
    };
  }

  // Essential acknowledgement is not a revocable preference (PRIV-D07).
  if (purpose.kind === 'essential')
    throw privacyDecisionError('privacy_essential_not_withdrawable');

  if (request.operation === 'decline') {
    if (state === 'declined') return { kind: 'noop', state };
    if (state === 'accepted' || state === 'requires_renewal')
      throw privacyDecisionError('privacy_use_revoke');
    if (state !== 'not_configured')
      // revoked / erased: already withdrawn, a "decline" adds nothing.
      return { kind: 'noop', state };
    return {
      kind: 'record',
      previousState: state,
      status: 'opted_out',
      reasonCode: PRIVACY_REASON_CODES.declined,
      noticeId: currentNotice?.id ?? null,
      noticeVersion: currentNotice?.version ?? null,
      noticeContentHash: currentNotice?.contentHash ?? null,
    };
  }

  // revoke — never depends on the notice's legal status or availability.
  if (state === 'revoked' || state === 'erased') return { kind: 'noop', state };
  if (state !== 'accepted' && state !== 'requires_renewal')
    throw privacyDecisionError('privacy_nothing_to_revoke');
  return {
    kind: 'record',
    previousState: state,
    status: 'opted_out',
    reasonCode:
      request.reasonCode && request.reasonCode !== PRIVACY_REASON_CODES.declined
        ? request.reasonCode
        : PRIVACY_REASON_CODES.ownerRevoked,
    noticeId: latest?.noticeId ?? null,
    noticeVersion: latest?.noticeVersion ?? null,
    noticeContentHash: latest?.noticeContentHash ?? null,
  };
}
