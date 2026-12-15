import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Max,
  MaxLength,
  Min,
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

/**
 * Where a simulated conversation stands in the agent's attendance flow. The
 * simulation stores nothing, so the previous response's `flow.state` is sent
 * back to continue a conversation from the same step.
 */
export class SimulatedFlowStateDto {
  @IsString()
  @MaxLength(32)
  nodeId!: string;

  @IsOptional()
  @IsString()
  @MaxLength(32)
  branchId?: string | null;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(24)
  @IsString({ each: true })
  @MaxLength(32, { each: true })
  visited?: string[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  turnsInNode?: number;

  /** Fields the simulated conversation already collected. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(60)
  @IsString({ each: true })
  @MaxLength(80, { each: true })
  knownFields?: string[];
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

  /** Continue from a step of the agent's attendance flow (flow mode only). */
  @IsOptional()
  @ValidateNested()
  @Type(() => SimulatedFlowStateDto)
  flowState?: SimulatedFlowStateDto;

  /** Compile and return the prompt without calling the model (no cost). */
  @IsOptional()
  @IsBoolean()
  promptOnly?: boolean;

  /** Include the full system policy and data payload in the response. */
  @IsOptional()
  @IsBoolean()
  includePrompt?: boolean;
}
