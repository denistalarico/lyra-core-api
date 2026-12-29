import { IsBoolean, IsOptional, IsUUID } from 'class-validator';

export class ReconcileDefaultBindingDto {
  @IsOptional()
  @IsUUID()
  channelId?: string;

  @IsOptional()
  @IsUUID()
  defaultAgentId?: string | null;

  /** L3/D10: with `linked`, puts one agent on the channel or takes it off. */
  @IsOptional()
  @IsUUID()
  agentId?: string;

  @IsOptional()
  @IsBoolean()
  linked?: boolean;
}
