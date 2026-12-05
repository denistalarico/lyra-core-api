import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateNested,
} from 'class-validator';

export class SimulatedMessageDto {
  /** `lead` is the contact writing in; `agent` is a reply the agent already sent. */
  @IsIn(['lead', 'agent'])
  from!: 'lead' | 'agent';

  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  text!: string;
}

export class SimulateAgentDecisionDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(40)
  @ValidateNested({ each: true })
  @Type(() => SimulatedMessageDto)
  messages!: SimulatedMessageDto[];

  /** The name the channel would show for the contact (WhatsApp profile name). */
  @IsOptional()
  @IsString()
  @MaxLength(160)
  leadName?: string;

  /** Compile and return the prompt without calling the model (no cost). */
  @IsOptional()
  @IsBoolean()
  promptOnly?: boolean;

  /** Include the full system policy and data payload in the response. */
  @IsOptional()
  @IsBoolean()
  includePrompt?: boolean;
}
