import { Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  Min,
  ValidateIf,
} from 'class-validator';
import {
  CLIENT_AREA_MODULE_KEYS,
  type ClientAreaModuleLevels,
} from '../client-area.types';
import { CLIENT_AREA_CONSENT_PURPOSES } from '../services/client-area-consent.service';
export class PutClientAreaModuleAccessDto {
  @IsObject() moduleLevels!: ClientAreaModuleLevels;
  /** F2 — omitted keys keep their value. */
  @IsOptional() @IsObject() responsibilities?: Record<string, boolean>;
}
export class ClientAreaConsentDecisionDto {
  @IsIn(CLIENT_AREA_CONSENT_PURPOSES) purposeKey!: string;
  @IsIn(['accept', 'decline', 'revoke']) decision!:
    | 'accept'
    | 'decline'
    | 'revoke';
  // PRIV-01: required to accept (the notice actually read); a decline or a
  // revocation never depends on a notice being available.
  @ValidateIf((dto: ClientAreaConsentDecisionDto) => dto.decision === 'accept')
  @IsUUID()
  noticeId?: string;
  @ValidateIf((dto: ClientAreaConsentDecisionDto) => dto.decision === 'accept')
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  contentHash?: string;
}
export class ClientAreaConsentErasureDto {
  @IsIn(CLIENT_AREA_CONSENT_PURPOSES) purposeKey!: string;
  @IsIn(['user_request', 'scope_closure', 'other']) reasonCode!:
    | 'user_request'
    | 'scope_closure'
    | 'other';
}
export class ListAuditChangesDto {
  @IsOptional() @IsUUID() companyContextId?: string;
  @IsOptional() @IsIn(CLIENT_AREA_MODULE_KEYS) moduleKey?: string;
  @IsOptional()
  @IsIn(['agency', 'client_area', 'system'])
  actorSurface?: string;
  @IsOptional() @IsUUID() actorUserId?: string;
  @IsOptional() @IsISO8601() from?: string;
  @IsOptional() @IsISO8601() to?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100000) page?: number;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}
