import {
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';

/** A person confirms an agent's appointment request on a date and time. */
export class ConfirmAppointmentRequestDto {
  @IsISO8601()
  startAt!: string;

  @IsOptional()
  @IsISO8601()
  endAt?: string;

  @IsOptional()
  @IsString()
  @MaxLength(80)
  timezone?: string;

  @IsOptional()
  @IsUUID()
  assignedUserId?: string;
}

/** A person declines an agent's appointment request. */
export class DeclineAppointmentRequestDto {
  @IsOptional()
  @IsString()
  @MaxLength(240)
  reason?: string;
}
