import { Type } from 'class-transformer';
import { AGENT_INTENTS } from '../../leadflow-agents/catalog/agent-scope.catalog';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsBoolean,
  IsIn,
  IsInt,
  IsObject,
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

  /**
   * What those fields say (`{ fulfillmentType: "delivery" }`), so a structured
   * condition of the flow can be judged. Entries of other fields are ignored.
   */
  @IsOptional()
  @IsObject()
  knownValues?: Record<string, string>;
}

/**
 * Where a simulated Support conversation stands (AG9): the previous response's
 * `support.state`. The simulation stores nothing, so the counters travel here.
 */
export class SimulatedSupportStateDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9)
  solutionAttempts?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(9)
  noBasisStreak?: number;
}

/** A made-up past purchase of the simulated contact. */
export class SimulatedHistoryDto {
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3650)
  daysAgo?: number;

  /**
   * Card fields, as in `businessContext` (e.g. `orderItems`). They pass through
   * the same allowlist as a real history; other keys never reach the model.
   */
  @IsObject()
  fields!: Record<string, unknown>;
}

export class SimulateAgentDecisionDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(40)
  @ValidateNested({ each: true })
  @Type(() => SimulatedMessageDto)
  messages!: SimulatedMessageDto[];

  /** Channel of the simulated contact; absent = WhatsApp (phone known). */
  @IsOptional()
  @IsIn(['whatsapp', 'sms', 'instagram', 'facebook_messenger', 'webchat'])
  channelType?: string;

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

  /** Past purchases, to preview how the agent uses the customer history. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @ValidateNested({ each: true })
  @Type(() => SimulatedHistoryDto)
  history?: SimulatedHistoryDto[];

  /**
   * Subjects the simulated conversation already redirected (the previous
   * response's `scope.redirected`): a second request on one of them goes to a
   * person instead of being redirected again.
   */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(5)
  @IsIn(AGENT_INTENTS, { each: true })
  scopeRedirected?: string[];

  /**
   * Turns in a row the simulated conversation already classified as
   * `out_of_scope_topic` (the previous response's `disposition.outOfScopeStreak`):
   * the second one in a row ends the conversation.
   */
  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(5)
  outOfScopeStreak?: number;

  /**
   * Support counters of the simulated conversation (the previous response's
   * `support.state`): solution attempts so far and `no_basis` replies in a row.
   */
  @IsOptional()
  @ValidateNested()
  @Type(() => SimulatedSupportStateDto)
  supportState?: SimulatedSupportStateDto;

  /**
   * Previews what the agent would do under another close mode (§8A.3); without
   * it the company-wide mode applies. Affects only this simulation.
   */
  @IsOptional()
  @IsIn(['off', 'shadow', 'live'])
  dispositionMode?: 'off' | 'shadow' | 'live';

  /**
   * Whether the sender is still a first contact the message filter screens (the
   * previous response's `inboundClassification.screeningOpen`). Without it,
   * a conversation with no agent reply yet is screened.
   */
  @IsOptional()
  @IsBoolean()
  inboundScreening?: boolean;

  /** Previews the message filter under another mode (§8B.3). */
  @IsOptional()
  @IsIn(['off', 'shadow', 'live'])
  inboundMode?: 'off' | 'shadow' | 'live';

  /** Compile and return the prompt without calling the model (no cost). */
  @IsOptional()
  @IsBoolean()
  promptOnly?: boolean;

  /** Include the full system policy and data payload in the response. */
  @IsOptional()
  @IsBoolean()
  includePrompt?: boolean;
}
