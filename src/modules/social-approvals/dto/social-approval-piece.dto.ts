import { Type } from 'class-transformer';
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
  IsUrl,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
  ValidateNested,
} from 'class-validator';
import {
  SOCIAL_APPROVAL_BOARD_COLUMNS,
  SOCIAL_APPROVAL_PIECE_KINDS,
  SOCIAL_APPROVAL_STAGE_COLORS,
  type SocialApprovalBoardColumn,
  type SocialApprovalStageColor,
} from '../entities';

export class SocialApprovalBoardQueryDto {
  @IsOptional() @IsIn(SOCIAL_APPROVAL_BOARD_COLUMNS) column?: string;
  @IsOptional() @IsString() @MaxLength(32) cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
  @IsOptional() @IsIn(['all', 'own', 'managed']) scope?:
    | 'all'
    | 'own'
    | 'managed';
  @IsOptional() @IsUUID() clientId?: string;
  @IsOptional() @IsUUID() planId?: string;
  @IsOptional() @IsUUID() campaignId?: string;
  @IsOptional() @IsIn(SOCIAL_APPROVAL_PIECE_KINDS) kind?: string;
  @IsOptional() @IsString() @MaxLength(120) search?: string;
}

/** The column to archive, under the same filters the board is showing. */
export class ArchiveApprovalBoardColumnDto {
  @IsIn(SOCIAL_APPROVAL_BOARD_COLUMNS) column!: SocialApprovalBoardColumn;
  @IsOptional() @IsIn(['all', 'own', 'managed']) scope?:
    | 'all'
    | 'own'
    | 'managed';
  @IsOptional() @IsUUID() clientId?: string;
  @IsOptional() @IsUUID() planId?: string;
  @IsOptional() @IsUUID() campaignId?: string;
  @IsOptional() @IsIn(SOCIAL_APPROVAL_PIECE_KINDS) kind?: string;
  @IsOptional() @IsString() @MaxLength(120) search?: string;
}

export class UpdateApprovalBoardStageDto {
  @IsIn(SOCIAL_APPROVAL_BOARD_COLUMNS) column!: SocialApprovalBoardColumn;
  @IsIn(SOCIAL_APPROVAL_STAGE_COLORS) color!: SocialApprovalStageColor;
  @IsString() @MaxLength(280) description!: string;
}

export class UpdateApprovalBoardPreferencesDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(SOCIAL_APPROVAL_BOARD_COLUMNS.length)
  @IsIn(SOCIAL_APPROVAL_BOARD_COLUMNS, { each: true })
  order?: SocialApprovalBoardColumn[];
  @IsOptional()
  @ValidateNested()
  @Type(() => UpdateApprovalBoardStageDto)
  stage?: UpdateApprovalBoardStageDto;
  @IsOptional() @IsBoolean() autoDeleteFinished?: boolean;
}

export class ApprovalCardDisplayDto {
  @IsOptional() @IsBoolean() thumbnail?: boolean;
  @IsOptional() @IsBoolean() client?: boolean;
  @IsOptional() @IsBoolean() origin?: boolean;
  @IsOptional() @IsBoolean() tags?: boolean;
}

export class UpdateApprovalPieceCardDto {
  @IsOptional() @IsString() @MinLength(1) @MaxLength(255) title?: string;
  @IsOptional()
  @IsIn(SOCIAL_APPROVAL_STAGE_COLORS)
  cardColor?: SocialApprovalStageColor;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(40, { each: true })
  tags?: string[];
  @IsOptional()
  @ValidateNested()
  @Type(() => ApprovalCardDisplayDto)
  display?: ApprovalCardDisplayDto;
}

export class ClientApprovalBoardQueryDto {
  @IsOptional()
  @IsIn(['awaiting_you', 'with_agency', 'approved', 'finished'])
  column?: 'awaiting_you' | 'with_agency' | 'approved' | 'finished';
  @IsOptional() @IsString() @MaxLength(32) cursor?: string;
  @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(100) limit?: number;
}

export class CreateStandalonePieceDto {
  @IsString() @MinLength(1) @MaxLength(255) title!: string;
  @IsIn(['text', 'link', 'file', 'media']) stepKind!:
    | 'text'
    | 'link'
    | 'file'
    | 'media';
  @IsOptional() @IsString() @MinLength(1) @MaxLength(20000) text?: string;
  /** D-29: http and https only; the server never fetches it. */
  @IsOptional()
  @IsUrl({ protocols: ['http', 'https'], require_protocol: true })
  @MaxLength(2048)
  url?: string;
  @IsOptional() @IsString() @MaxLength(255) linkLabel?: string;
  @IsOptional() @IsUUID() mediaAssetId?: string;
  @IsOptional() @IsString() @MaxLength(255) fileName?: string;
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsUUID('all', { each: true })
  mediaAssetIds?: string[];
  @IsOptional() @IsString() @MaxLength(2000) description?: string;
  /** Library creatives; the server sends the current version of each. */
  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(20)
  @IsUUID('all', { each: true })
  creativeAssetIds?: string[];
  @IsOptional() @IsUUID() workProjectId?: string;
  @IsOptional() @IsUUID() workTaskId?: string;
  @IsOptional() @IsUUID() workSubtaskId?: string;
}

export class ApprovalWorkTasksQueryDto {
  @IsOptional() @IsUUID() projectId?: string;
}

export class FinishSocialApprovalPieceDto {
  @IsOptional() @IsString() @MaxLength(2000) reason?: string;
}

export class UpdateSocialApprovalSettingsDto {
  @IsOptional() @IsBoolean() internalApprovalEnabled?: boolean;
  @IsOptional() @IsBoolean() agencyReviewsClientContent?: boolean;
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  internalApproverUserIds?: string[];
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @IsUUID('all', { each: true })
  clientApproverMembershipIds?: string[];
  @IsOptional() @IsIn(['first', 'all']) clientDecisionPolicy?: 'first' | 'all';
  @IsOptional() @IsBoolean() clientCanEditText?: boolean;
  @IsOptional() @IsBoolean() sendToConversation?: boolean;
  @IsOptional() @IsBoolean() registerDecisionsInConversation?: boolean;
  @IsOptional() @IsUUID() teamChatChannelId?: string | null;
  @IsOptional() @IsObject() notificationEvents?: Record<string, unknown>;
}

/** One edited row of a plan or campaign table; omitted fields stay as they are. */
export class ApprovalTableRowEditDto {
  @IsInt() @Min(0) @Max(999) index!: number;
  @IsOptional() @IsString() @MaxLength(240) title?: string;
  @IsOptional() @IsString() @MaxLength(120) objective?: string;
  @IsOptional() @IsString() @MaxLength(4000) theme?: string;
  @IsOptional() @IsString() @MaxLength(4000) keyMessage?: string;
}

export class ApprovalTableEditDto {
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(500)
  @ValidateNested({ each: true })
  @Type(() => ApprovalTableRowEditDto)
  rows!: ApprovalTableRowEditDto[];
}
