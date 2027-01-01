import { Transform } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  Matches,
  Max,
  MaxLength,
  Min,
  NotEquals,
} from 'class-validator';
import { AI_CREDIT_MAX_AMOUNT } from '../../ai-credits/ai-credit-wallet.service';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

class AdminAiCreditOperationDto {
  @Transform(trim)
  @IsString()
  @Length(5, 500)
  reason!: string;

  /** The screen creates one per intent and repeats it on retry. */
  @Matches(/^[A-Za-z0-9_.:-]{8,120}$/)
  idempotencyKey!: string;
}

export class GrantAiCreditsDto extends AdminAiCreditOperationDto {
  @IsInt()
  @Min(1)
  @Max(AI_CREDIT_MAX_AMOUNT)
  credits!: number;

  /** Purchased credits come only from a purchase. */
  @IsIn(['included', 'promotional'])
  category!: 'included' | 'promotional';

  @IsOptional()
  @IsISO8601({ strict: true })
  expiresAt?: string;

  @IsOptional()
  @Transform(trim)
  @IsString()
  @MaxLength(160)
  sourceReference?: string;

  @IsOptional()
  @IsUUID()
  payerTenantId?: string;
}

export class AdjustAiCreditsDto extends AdminAiCreditOperationDto {
  @IsUUID()
  lotId!: string;

  /** Signed: negative takes away. */
  @IsInt()
  @NotEquals(0)
  @Min(-AI_CREDIT_MAX_AMOUNT)
  @Max(AI_CREDIT_MAX_AMOUNT)
  credits!: number;
}

export class ReverseAiCreditsDto extends AdminAiCreditOperationDto {
  @IsOptional()
  @IsUUID()
  lotId?: string;

  @IsOptional()
  @IsUUID()
  reservationId?: string;

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(AI_CREDIT_MAX_AMOUNT)
  credits?: number;
}
