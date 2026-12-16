import {
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
} from 'class-validator';

export class PatchCrmOpportunityFulfillmentDto {
  @IsString()
  @MaxLength(40)
  status!: string;

  /** Omitted keeps the ETA of an unchanged status; null clears it. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(10080)
  etaMinutes?: number | null;

  @IsOptional()
  @IsInt()
  expectedVersion?: number;
}
