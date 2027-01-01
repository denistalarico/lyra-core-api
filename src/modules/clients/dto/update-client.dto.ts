import {
  ArrayMaxSize,
  ArrayUnique,
  Equals,
  IsArray,
  IsDateString,
  IsEnum,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
} from 'class-validator';
import {
  AgencyClientHealthStatus,
  AgencyClientLifecycleStage,
  AgencyClientStatus,
} from '../enums';

export class UpdateClientDto {
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  companyContactIds?: string[];

  @IsOptional()
  @IsUUID()
  contactId?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(180)
  displayName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(180)
  legalName?: string | null;

  @IsOptional()
  @IsEnum(AgencyClientStatus)
  status?: AgencyClientStatus;

  @IsOptional()
  @IsEnum(AgencyClientLifecycleStage)
  lifecycleStage?: AgencyClientLifecycleStage;

  @IsOptional()
  @IsEnum(AgencyClientHealthStatus)
  healthStatus?: AgencyClientHealthStatus;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  segment?: string | null;

  @IsOptional()
  @IsUUID()
  accountOwnerId?: string | null;

  /** It names the client's AI credit wallet: no request chooses it. */
  @Equals(undefined, { message: 'managedTenantId is assigned by the platform' })
  managedTenantId?: string | null;

  @IsOptional()
  @IsDateString()
  startDate?: string | null;

  @IsOptional()
  @IsDateString()
  endDate?: string | null;

  @IsOptional()
  @IsString()
  notes?: string | null;

  @IsOptional()
  @IsObject()
  metadata?: Record<string, unknown> | null;
}
