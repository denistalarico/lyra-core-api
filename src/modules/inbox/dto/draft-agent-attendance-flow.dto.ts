import { IsString, MaxLength, MinLength } from 'class-validator';
import { AGENT_ATTENDANCE_LIMITS } from '../../leadflow-agents/catalog/agent-attendance.catalog';

export class DraftAgentAttendanceFlowDto {
  /** The text on screen ("Como você quer que o agente atenda?"), saved or not. */
  @IsString()
  @MinLength(1)
  @MaxLength(AGENT_ATTENDANCE_LIMITS.instructions)
  text!: string;
}
