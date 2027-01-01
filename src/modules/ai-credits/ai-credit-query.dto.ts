import { Transform, Type } from 'class-transformer';
import {
  IsInt,
  IsISO8601,
  IsOptional,
  Matches,
  Max,
  Min,
} from 'class-validator';

const emptyToUndefined = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.trim() === '' ? undefined : value;

export class AiCreditStatementQueryDto {
  /** `nextCursor` of the previous page. */
  @IsOptional()
  @Transform(emptyToUndefined)
  @Matches(/^\d{1,18}$/)
  before?: string;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(100)
  limit = 50;
}

export class AiCreditPeriodQueryDto {
  /** Inclusive; default: the start of the current month, UTC. */
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsISO8601({ strict: true })
  from?: string;

  /** Exclusive. */
  @IsOptional()
  @Transform(emptyToUndefined)
  @IsISO8601({ strict: true })
  to?: string;
}

export const aiCreditPeriod = (query: AiCreditPeriodQueryDto) => ({
  from: query.from ? new Date(query.from) : undefined,
  to: query.to ? new Date(query.to) : undefined,
});
