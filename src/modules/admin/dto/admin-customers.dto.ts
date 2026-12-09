import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import {
  PlatformAccountStatus,
  PlatformAccountType,
} from '../../platform/enums/platform-account.enums';
import { PlatformProductKey } from '../../platform/enums/platform-product.enums';
import type { PlatformAdminAuditOutcome } from '../entities/platform-admin-audit-event.entity';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;
const emptyToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export class ListAdminCustomersQueryDto {
  @IsOptional()
  @Transform(emptyToUndefined)
  @Transform(trim)
  @IsString()
  @MaxLength(120)
  q?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn(Object.values(PlatformAccountType))
  type?: PlatformAccountType;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn(Object.values(PlatformAccountStatus))
  status?: PlatformAccountStatus;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn(Object.values(PlatformProductKey))
  product?: PlatformProductKey;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 25;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(200)
  cursor?: string;
}

const IDENT = /^[A-Za-z0-9_.:-]{1,120}$/;

export class ListAdminAuditEventsQueryDto {
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsUUID()
  actorAdminId?: string;

  /** Exact action, e.g. `admin.customers.viewed`. */
  @IsOptional()
  @Transform(emptyToUndefined)
  @Matches(IDENT)
  action?: string;

  /** Action prefix, e.g. `admin.customers.`. */
  @IsOptional()
  @Transform(emptyToUndefined)
  @Matches(IDENT)
  actionPrefix?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @Matches(IDENT)
  targetType?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(160)
  targetId?: string;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsIn(['success', 'denied', 'failure'])
  outcome?: PlatformAdminAuditOutcome;

  /** Inclusive lower bound (ISO 8601). */
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsISO8601({ strict: true })
  from?: string;

  /** Exclusive upper bound (ISO 8601). */
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsISO8601({ strict: true })
  to?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 25;

  @IsOptional()
  @Transform(emptyToUndefined)
  @IsString()
  @MaxLength(200)
  cursor?: string;
}
