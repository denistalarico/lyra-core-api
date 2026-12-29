import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  NotContains,
  ValidateNested,
} from 'class-validator';
import { ConfirmLeadFlowOperationsActionDto } from '../../leadflow-agents/dto';
import { ORION_CHANNELS, ORION_FORMATS } from '../orion-work-rules';

/** `POST /orion/ask` (Operations Room). Scope never comes from the body. */
export class AskOrionDto {
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  text!: string;

  /** The agent answering; omit when the question is for the Orion. */
  @IsOptional()
  @IsUUID()
  agentId?: string;

  @IsOptional()
  @IsUUID()
  clientTurnId?: string;

  /** F9 — the screen shows the proposal card and confirms on the Orion routes. */
  @IsOptional()
  @IsBoolean()
  supportsActions?: boolean;

  /** F10 — the screen holds a file for a new piece; it is not sent here. */
  @IsOptional()
  @IsBoolean()
  hasAttachment?: boolean;
}

/** A message of the private conversation with the Orion. */
export class SendOrionMessageDto {
  @IsString()
  @MaxLength(1000)
  // Not blank, and no NUL, which the database refuses.
  @Matches(/\S/)
  @NotContains('\u0000')
  text!: string;

  /** Client-generated: a retry never stores or pays twice. */
  @IsUUID()
  clientMessageId!: string;

  /** F9 — the screen shows the proposal card and confirms it. */
  @IsOptional()
  @IsBoolean()
  supportsActions?: boolean;

  /** F10 — the screen holds a file for a new piece; it is not sent here. */
  @IsOptional()
  @IsBoolean()
  hasAttachment?: boolean;
}

/** F10 — what the person changed on the card; other fields are ignored. */
export class OrionDraftDto {
  @IsOptional()
  @IsString()
  @MaxLength(180)
  @NotContains('\u0000')
  title?: string;

  @IsOptional()
  @IsString()
  @MaxLength(5000)
  @NotContains('\u0000')
  caption?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(ORION_CHANNELS.length)
  @IsIn(ORION_CHANNELS, { each: true })
  channels?: string[];

  @IsOptional()
  @IsIn(['', ...ORION_FORMATS])
  format?: string;

  @IsOptional()
  @Matches(/^(\d{4}-\d{2}-\d{2})?$/)
  plannedDate?: string;

  @IsOptional()
  @Matches(/^(([01]\d|2[0-3]):[0-5]\d)?$/)
  plannedTime?: string;

  @IsOptional()
  @IsString()
  @MaxLength(4000)
  @NotContains('\u0000')
  comment?: string;
}

/** The click on a card: F9 sends only the revision. */
export class ConfirmOrionActionDto extends ConfirmLeadFlowOperationsActionDto {
  @IsOptional()
  @ValidateNested()
  @Type(() => OrionDraftDto)
  draft?: OrionDraftDto;
}
