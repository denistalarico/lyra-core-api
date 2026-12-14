import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { AGENT_ATTENDANCE_LIMITS } from '../../leadflow-agents/catalog/agent-attendance.catalog';

export class AnalyzeAgentAttendanceDto {
  /** `draft_flow` arrives with the flow contract; only the review exists. */
  @IsIn(['review'])
  intent!: 'review';

  /** The text on screen, saved or not. Absent = the saved instructions. */
  @IsOptional()
  @IsString()
  @MaxLength(AGENT_ATTENDANCE_LIMITS.instructions)
  text?: string;
}
