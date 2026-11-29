import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import { ALL_PRIVACY_PURPOSE_KEYS } from '../privacy-core/privacy-purposes';

const REVOCATION_REASON_CODES = [
  'preference_changed',
  'purpose_not_accepted',
  'retention_not_accepted',
  'other',
] as const;

/**
 * PRIV-01 unified decision body. Carries NO scope: the company comes from the
 * server-resolved context, never from the body.
 */
export class PrivacyDecisionDto {
  @IsIn([...ALL_PRIVACY_PURPOSE_KEYS])
  purposeKey!: string;

  @IsIn(['accept', 'decline', 'revoke'])
  decision!: 'accept' | 'decline' | 'revoke';

  @ValidateIf((dto: PrivacyDecisionDto) => dto.decision === 'accept')
  @IsUUID()
  noticeId?: string;

  @ValidateIf((dto: PrivacyDecisionDto) => dto.decision === 'accept')
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  contentHash?: string;

  @IsOptional()
  @IsIn([...REVOCATION_REASON_CODES])
  reasonCode?: (typeof REVOCATION_REASON_CODES)[number];
}

export class PrivacyErasureDto {
  @IsIn([...ALL_PRIVACY_PURPOSE_KEYS])
  purposeKey!: string;

  @IsIn(['user_request', 'scope_closure', 'other'])
  reasonCode!: 'user_request' | 'scope_closure' | 'other';
}

export class PrivacyHistoryQueryDto {
  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  page?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit?: number;
}
