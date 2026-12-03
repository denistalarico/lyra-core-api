import {
  IsDateString,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';
import { ActivityPriority, ActivityType } from '../../../activities/enums';

/**
 * 2026-12-03 — an activity on a project, as the Client Area creates it: the
 * project link, source and visibility are set by the server, never sent.
 */
export class CreateProjectActivityDto {
  @IsEnum(ActivityType)
  type!: ActivityType;

  @IsString()
  @MaxLength(180)
  summary!: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  note?: string | null;

  @IsOptional()
  @IsDateString()
  dueAt?: string | null;

  @IsOptional()
  @IsEnum(ActivityPriority)
  priority?: ActivityPriority;
}

export class CompleteProjectActivityDto {
  @IsOptional()
  @IsString()
  @MaxLength(4000)
  feedback?: string | null;
}
