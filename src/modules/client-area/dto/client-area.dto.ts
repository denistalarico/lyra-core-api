import {
  IsEmail,
  IsIn,
  IsOptional,
  IsObject,
  IsString,
  IsUUID,
  Matches,
  MaxLength,
} from 'class-validator';
import {
  CLIENT_AREA_ROLES,
  CLIENT_AREA_ACCOUNT_ROLES,
  type ClientAreaAccountRole,
  type ClientAreaModuleLevels,
} from '../client-area.types';

/**
 * CA2 — request bodies of the Client Area invitation/reset endpoints and of
 * the Agency member management routes. With the global
 * `forbidNonWhitelisted` pipe, anything not declared here (a `role`,
 * `companyContextId` or `email` in an acceptance body) is refused — company,
 * role and email of an acceptance only ever come from the invitation row.
 */

const TOKEN_PATTERN = /^[0-9a-f]{64}$/;

export class ClientAreaInvitationTokenDto {
  @IsString()
  @Matches(TOKEN_PATTERN)
  token!: string;
}

export class AcceptClientAreaInvitationDto extends ClientAreaInvitationTokenDto {
  @IsIn(['signup', 'login'])
  mode!: 'signup' | 'login';

  @IsOptional()
  @IsString()
  @MaxLength(256)
  password?: string;

  @IsOptional()
  @IsString()
  @MaxLength(256)
  passwordConfirmation?: string;

  @IsOptional()
  @IsString()
  @MaxLength(120)
  displayName?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2048)
  twoFactorToken?: string;

  @IsOptional()
  @IsString()
  @MaxLength(16)
  code?: string;
}

export class ClientAreaInvitationTwoFactorEmailDto {
  @IsString()
  @MaxLength(2048)
  twoFactorToken!: string;
}

export class ClientAreaForgotPasswordDto {
  @IsEmail()
  @MaxLength(160)
  email!: string;
}

export class ClientAreaResetPasswordDto {
  @IsString()
  @Matches(TOKEN_PATTERN)
  token!: string;

  @IsString()
  @MaxLength(256)
  password!: string;

  @IsString()
  @MaxLength(256)
  passwordConfirmation!: string;
}

export class CreateClientAreaInvitationDto {
  @IsOptional()
  @IsIn(CLIENT_AREA_ACCOUNT_ROLES)
  accountRole?: ClientAreaAccountRole;
  @IsOptional() @IsObject() moduleLevels?: ClientAreaModuleLevels;
  /** CA4 primary Agency intent. The server derives the delivery email. */
  @IsOptional()
  @IsUUID()
  contactId?: string;

  /** CA2 compatibility only; server resolves one eligible CRM person or fails closed. */
  @IsOptional()
  @IsEmail()
  @MaxLength(160)
  email?: string;

  @IsOptional()
  @IsIn(CLIENT_AREA_ROLES)
  role?: string;
}

/** 2026-12-01 — login created by the agency with an initial password. */
export class ProvisionClientAreaMemberDto {
  @IsUUID()
  contactId!: string;

  @IsOptional()
  @IsIn(CLIENT_AREA_ACCOUNT_ROLES)
  accountRole?: ClientAreaAccountRole;

  @IsOptional() @IsObject() moduleLevels?: ClientAreaModuleLevels;

  /** Required for a new account; ignored when the person already has one. */
  @IsOptional()
  @IsString()
  @MaxLength(128)
  password?: string;

  @IsOptional()
  @IsString()
  @MaxLength(128)
  passwordConfirmation?: string;
}

export class ChangeClientAreaMemberRoleDto {
  @IsIn(CLIENT_AREA_ROLES)
  role!: string;
}
