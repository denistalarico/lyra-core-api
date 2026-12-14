import { IsString, Matches } from 'class-validator';

export class ConfirmAttendanceReviewDto {
  /** The `textHash` returned by the analysis the person agreed with. */
  @IsString()
  @Matches(/^[a-f0-9]{64}$/)
  textHash!: string;
}
