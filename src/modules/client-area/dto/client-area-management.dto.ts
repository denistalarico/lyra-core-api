import {
  IsBoolean,
  IsIn,
  IsOptional,
  IsObject,
  IsString,
  IsUUID,
  ValidateIf,
  Matches,
  MaxLength,
  IsInt,
  Min,
  Max,
} from 'class-validator';
import {
  CLIENT_AREA_ANALYTICS_PRODUCTS,
  type ClientAreaAnalyticsProduct,
  type ClientAreaRole,
  type ClientAreaModuleSettings,
} from '../client-area.types';

const HEX = /^#[0-9a-fA-F]{6}$/;

export class PatchClientAreaSettingsDto {
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsIn(['agency', 'custom']) brandingMode?: 'agency' | 'custom';
  @IsOptional() @IsString() @MaxLength(120) displayName?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) logoLightUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) logoDarkUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) markLightUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) markDarkUrl?: string | null;
  @IsOptional() @IsString() @MaxLength(2000) faviconUrl?: string | null;
  @IsOptional() @Matches(HEX) primaryColor?: string | null;
  @IsOptional() @Matches(HEX) secondaryColor?: string | null;
  @IsOptional() @IsIn(['centered', 'split']) loginLayout?: 'centered' | 'split';
  @IsOptional() @IsString() @MaxLength(160) loginHeading?: string | null;
  @IsOptional() @IsString() @MaxLength(500) loginSupportingText?: string | null;
  @IsOptional() @Matches(HEX) loginBackgroundColor?: string | null;
  @IsOptional()
  @IsIn(['client_admin', 'client_operator', 'client_viewer'])
  defaultRole?: ClientAreaRole;
  @IsOptional() @IsBoolean() approvalsDefaultEnabled?: boolean;
  @IsOptional() @IsBoolean() conversationsDefaultEnabled?: boolean;
  @IsOptional() @IsBoolean() anonymizeTeam?: boolean;
  @IsOptional() @IsIn(['default', 'custom']) domainMode?: 'default' | 'custom';
  @IsOptional() @IsString() @MaxLength(253) customDomain?: string | null;
}

/**
 * PD3 — self-context activation has its own route rather than a field on
 * `PatchClientAreaSettingsDto`, because switching it off must also revoke the
 * self Client Area sessions and write an audit row. A generic settings PATCH
 * would make that side effect invisible.
 */
export class PatchClientAreaSelfSettingsDto {
  @IsBoolean() selfEnabled!: boolean;
}

export class GrantClientAreaSelfAccessDto {
  @IsUUID() userId!: string;
  @IsOptional()
  @IsIn(['client_admin', 'client_operator', 'client_viewer'])
  role?: ClientAreaRole;
}

export class PatchClientAreaSelfAccessRoleDto {
  @IsIn(['client_admin', 'client_operator', 'client_viewer'])
  role!: ClientAreaRole;
}

export class PatchClientAreaCompanySettingsDto {
  @IsOptional() @IsObject() moduleSettings?: ClientAreaModuleSettings;
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined)
  @IsBoolean()
  allowAiCostActions?: boolean;
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined)
  @IsBoolean()
  allowMediaSpendActions?: boolean;
  /** F8 (D17) — only the agency sets the monthly quota. */
  @ValidateIf((_object: unknown, value: unknown) => value !== undefined)
  @IsInt()
  @Min(0)
  @Max(10000)
  aiAnalysesPerMonth?: number;
  @IsOptional() @IsBoolean() enabled?: boolean;
  @IsOptional() @IsBoolean() approvalsEnabled?: boolean;
  @IsOptional() @IsBoolean() conversationsEnabled?: boolean;
  @IsOptional()
  @IsIn(['client_admin', 'client_operator', 'client_viewer'])
  defaultRole?: ClientAreaRole;
  /** CA-AN1 (D-AN-9) — order of the unified Visão Geral. */
  @IsOptional()
  @IsIn(CLIENT_AREA_ANALYTICS_PRODUCTS)
  analyticsOverviewFirst?: ClientAreaAnalyticsProduct;
}
