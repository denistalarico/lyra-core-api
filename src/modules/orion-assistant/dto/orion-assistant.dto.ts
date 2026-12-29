import {
  IsBoolean,
  IsNotEmpty,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
  NotContains,
} from 'class-validator';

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
}
