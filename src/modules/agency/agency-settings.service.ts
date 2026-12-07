import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { createHash, randomInt, randomUUID } from 'crypto';
import { generateSecret, generateURI, verify } from 'otplib';
import * as QRCode from 'qrcode';
import { In, IsNull, Repository } from 'typeorm';
import { SettingsCryptoService } from '../../common/crypto/settings-crypto.service';
import { FilesService } from '../../common/files/files.service';
import {
  EmailService,
  type EmailTransportOverride,
} from '../email/email.service';
import { renderTransactionalEmail } from '../email/templates/transactional-email.template';
import {
  emailHtmlToText,
  renderLeadEmail,
  sanitizeEmailHtml,
} from '../email/templates/lead-email.template';
import { publicAssetUrl } from '../email/public-asset-url';
import { resolveUserWhatsAppPhone, whatsappLink } from './user-whatsapp-phone';
import {
  AgencyEmailTwoFactorCodeEntity,
  AgencyPasswordResetEntity,
  AgencyUserLoginEventEntity,
  AgencyUserSecuritySettingsEntity,
  AgencyUserSessionEntity,
  AgencyUserTrustedDeviceEntity,
} from './entities/agency-auth.entities';
import {
  AgencyUserNotificationPreferencesEntity,
  AgencyUserPreferencesEntity,
  AgencyUserProfileEntity,
  AgencyWorkspaceAdvancedSettingsEntity,
  AgencyWorkspaceAppsSettingsEntity,
  AgencyWorkspaceCompanySettingsEntity,
  AgencyWorkspaceEmailSettingsEntity,
  AgencyWorkspaceFinanceSettingsEntity,
  AgencyWorkspaceIntegrationEntity,
  AgencyWorkspaceNotificationSettingsEntity,
  AgencyWorkspaceSecuritySettingsEntity,
  AgencyWorkspaceSubscriptionSettingsEntity,
  AgencyWorkspaceUserEntity,
  AgencyWorkspaceUserPermissionEntity,
} from './entities/agency-settings.entities';
import {
  ConfirmAgencyTwoFactorDto,
  InviteAgencyWorkspaceUserDto,
  PatchAgencyAdvancedDto,
  PatchAgencyAppsDto,
  PatchAgencyAppAvailabilityDto,
  PatchAgencyEmailDto,
  PatchAgencyFinanceDto,
  PatchAgencyIntegrationsDto,
  PatchAgencyNotificationsDto,
  PatchAgencyPermissionMatrixDto,
  PatchAgencySecurityDto,
  PatchAgencyUserPreferencesDto,
  PatchAgencyUserProfileDto,
  PatchAgencyUserPermissionOverrideDto,
  PatchAgencyUserSecurityDto,
  PatchAgencyWorkspaceCompanyDto,
  PatchAgencyWorkspaceUserAccessDto,
  SetupAgencyTwoFactorDto,
} from './dto/agency-settings.dto';
import {
  getDangerousPermissionKeys,
  getPermissionDefinition,
  getPermissionFunctionalGroups,
  PlatformPermissionService,
} from '../permissions';

const AGENCY_CONNECTION = 'agency';
import {
  ACCESS_KEYS,
  resolveModuleAccess,
} from '../permissions/catalog/module-access.catalog';
import {
  FinanceDocumentSequence,
  FinanceFiscalProfile,
  FinanceSetting,
} from '../finance/entities';
import { FinanceBrazilTaxRegime, FinanceDocumentType } from '../finance/enums';
import { PlatformRoleKey } from '../permissions/enums/permission.enums';
import { syncAgencySelfContact } from './agency-self-contact';
import { AgencyAuthService } from './agency-auth.service';

const AGENCY_APP_KEYS = [
  'dashboard',
  'messages',
  'projects',
  'tasks',
  'calendar',
  'clients',
  'sales',
  'finance',
  'profitability',
  'settings',
] as const;
const TOGGLABLE_APPS = [
  'messages',
  'calendar',
  'knowledge',
  'contacts',
  'clients',
  'finance',
  'team',
];
const SIDEBAR_ADDONS = ['clientArea', 'forms'];

const AGENCY_WORKSPACE_ROLES = ['owner', 'admin', 'manager', 'member'] as const;
type AgencyWorkspaceRoleKey = (typeof AGENCY_WORKSPACE_ROLES)[number];
type AgencyPermissionAccessValue = 'full' | 'partial' | 'blocked';
type AgencyPermissionMatrix = Record<
  string,
  Record<AgencyWorkspaceRoleKey, AgencyPermissionAccessValue>
>;

@Injectable()
export class AgencySettingsService {
  constructor(
    @InjectRepository(AgencyUserPreferencesEntity, AGENCY_CONNECTION)
    private readonly preferencesRepo: Repository<AgencyUserPreferencesEntity>,
    @InjectRepository(AgencyUserProfileEntity, AGENCY_CONNECTION)
    private readonly profileRepo: Repository<AgencyUserProfileEntity>,
    @InjectRepository(AgencyWorkspaceCompanySettingsEntity, AGENCY_CONNECTION)
    private readonly companyRepo: Repository<AgencyWorkspaceCompanySettingsEntity>,
    @InjectRepository(AgencyWorkspaceEmailSettingsEntity, AGENCY_CONNECTION)
    private readonly emailRepo: Repository<AgencyWorkspaceEmailSettingsEntity>,
    @InjectRepository(
      AgencyWorkspaceNotificationSettingsEntity,
      AGENCY_CONNECTION,
    )
    private readonly workspaceNotificationsRepo: Repository<AgencyWorkspaceNotificationSettingsEntity>,
    @InjectRepository(
      AgencyUserNotificationPreferencesEntity,
      AGENCY_CONNECTION,
    )
    private readonly userNotificationPreferencesRepo: Repository<AgencyUserNotificationPreferencesEntity>,
    @InjectRepository(AgencyWorkspaceSecuritySettingsEntity, AGENCY_CONNECTION)
    private readonly workspaceSecurityRepo: Repository<AgencyWorkspaceSecuritySettingsEntity>,
    @InjectRepository(AgencyUserSecuritySettingsEntity, AGENCY_CONNECTION)
    private readonly userSecurityRepo: Repository<AgencyUserSecuritySettingsEntity>,
    @InjectRepository(AgencyUserSessionEntity, AGENCY_CONNECTION)
    private readonly userSessionsRepo: Repository<AgencyUserSessionEntity>,
    @InjectRepository(AgencyUserTrustedDeviceEntity, AGENCY_CONNECTION)
    private readonly trustedDevicesRepo: Repository<AgencyUserTrustedDeviceEntity>,
    @InjectRepository(AgencyUserLoginEventEntity, AGENCY_CONNECTION)
    private readonly loginEventsRepo: Repository<AgencyUserLoginEventEntity>,
    @InjectRepository(AgencyEmailTwoFactorCodeEntity, AGENCY_CONNECTION)
    private readonly emailTwoFactorRepo: Repository<AgencyEmailTwoFactorCodeEntity>,
    @InjectRepository(AgencyWorkspaceAppsSettingsEntity, AGENCY_CONNECTION)
    private readonly appsRepo: Repository<AgencyWorkspaceAppsSettingsEntity>,
    @InjectRepository(AgencyWorkspaceFinanceSettingsEntity, AGENCY_CONNECTION)
    private readonly financeRepo: Repository<AgencyWorkspaceFinanceSettingsEntity>,
    @InjectRepository(
      AgencyWorkspaceSubscriptionSettingsEntity,
      AGENCY_CONNECTION,
    )
    private readonly subscriptionsRepo: Repository<AgencyWorkspaceSubscriptionSettingsEntity>,
    @InjectRepository(AgencyWorkspaceAdvancedSettingsEntity, AGENCY_CONNECTION)
    private readonly advancedRepo: Repository<AgencyWorkspaceAdvancedSettingsEntity>,
    @InjectRepository(AgencyWorkspaceIntegrationEntity, AGENCY_CONNECTION)
    private readonly integrationsRepo: Repository<AgencyWorkspaceIntegrationEntity>,
    @InjectRepository(AgencyWorkspaceUserEntity, AGENCY_CONNECTION)
    private readonly workspaceUsersRepo: Repository<AgencyWorkspaceUserEntity>,
    @InjectRepository(AgencyWorkspaceUserPermissionEntity, AGENCY_CONNECTION)
    private readonly permissionsRepo: Repository<AgencyWorkspaceUserPermissionEntity>,
    private readonly filesService: FilesService,
    private readonly cryptoService: SettingsCryptoService,
    private readonly emailService: EmailService,
    private readonly platformPermissionService: PlatformPermissionService,
    private readonly agencyAuthService: AgencyAuthService,
  ) {}

  async getPreferences(tenantId: string, userId: string) {
    return (
      (await this.preferencesRepo.findOne({ where: { tenantId, userId } })) ??
      this.preferencesRepo.create({ tenantId, userId })
    );
  }

  async patchPreferences(
    tenantId: string,
    userId: string,
    dto: PatchAgencyUserPreferencesDto,
  ) {
    await this.preferencesRepo.upsert({ tenantId, userId, ...dto }, [
      'tenantId',
      'userId',
    ]);

    return this.getPreferences(tenantId, userId);
  }

  async getProfile(tenantId: string, userId: string) {
    return (
      (await this.profileRepo.findOne({ where: { tenantId, userId } })) ??
      this.profileRepo.create({ tenantId, userId })
    );
  }

  async patchProfile(
    tenantId: string,
    userId: string,
    dto: PatchAgencyUserProfileDto,
  ) {
    const { emailSignatureHtml, ...profileDto } = dto;
    await this.profileRepo.upsert(
      {
        tenantId,
        userId,
        ...profileDto,
        phone: dto.phone ?? null,
        whatsappPhone: dto.whatsappPhone ?? null,
        // Omitir o campo mantém o padrão histórico: o telefone é o WhatsApp.
        whatsappSameAsPhone: dto.whatsappSameAsPhone ?? true,
        jobTitle: dto.jobTitle ?? null,
        // Omitida, a assinatura fica como está (clientes antigos do PATCH).
        ...(emailSignatureHtml !== undefined
          ? {
              emailSignatureHtml: sanitizeEmailHtml(emailSignatureHtml) || null,
            }
          : {}),
      },
      ['tenantId', 'userId'],
    );

    return this.getProfile(tenantId, userId);
  }

  /**
   * Imagem colada no editor de e-mail (assinatura ou mensagem ao lead). Fica
   * pública e absoluta: quem a abre é o cliente de e-mail do lead, sem sessão.
   */
  async uploadEmailImage(
    tenantId: string,
    userId: string,
    file: Express.Multer.File,
  ) {
    const stored = await this.filesService.uploadEmailImageAsset({
      file,
      basePath: `agency/tenants/${tenantId}/users/${userId}/email-images/${Date.now()}-${randomUUID().slice(0, 8)}`,
      maxDimension: 1200,
    });
    const url = publicAssetUrl(stored.url);

    if (!url) {
      throw new ServiceUnavailableException(
        'O endereço público da API não está configurado; imagens em e-mail não abririam para o destinatário.',
      );
    }

    return { url };
  }

  async uploadProfileAvatar(
    tenantId: string,
    userId: string,
    file: Express.Multer.File,
  ) {
    const stored = await this.filesService.uploadImageAsset({
      file,
      path: `agency/tenants/${tenantId}/users/${userId}/avatar-${Date.now()}.webp`,
      maxDimension: 512,
    });

    await this.profileRepo.upsert(
      {
        tenantId,
        userId,
        avatarUrl: stored.url,
        avatarPath: stored.path,
      },
      ['tenantId', 'userId'],
    );

    return {
      avatarUrl: stored.url,
      avatarPath: stored.path,
    };
  }

  async getCompany(tenantId: string, workspaceId: string) {
    return (
      (await this.companyRepo.findOne({ where: { tenantId, workspaceId } })) ??
      this.companyRepo.create({ tenantId, workspaceId })
    );
  }

  async patchCompany(
    tenantId: string,
    workspaceId: string,
    dto: PatchAgencyWorkspaceCompanyDto,
  ) {
    const { firstWeekday, city, state, ...companyDto } = dto;
    const existing = await this.getCompany(tenantId, workspaceId);
    const location = Object.fromEntries(
      Object.entries({ city, state })
        .filter(([, value]) => value !== undefined)
        .map(([key, value]) => [key, value?.trim() || null]),
    );
    await this.companyRepo.upsert(
      {
        tenantId,
        workspaceId,
        ...companyDto,
        website: companyDto.website ?? null,
        supportEmail: companyDto.supportEmail ?? null,
        billingEmail: companyDto.billingEmail ?? null,
        phone: companyDto.phone ?? null,
        addressLine: companyDto.addressLine ?? null,
        industry: companyDto.industry ?? null,
        companySize: companyDto.companySize ?? null,
        metadata: {
          ...(existing.metadata ?? {}),
          ...(firstWeekday ? { firstWeekday } : {}),
          ...location,
        },
      },
      ['tenantId', 'workspaceId'],
    );
    // Keeps the agency's own contact in step; settings save never fails on it.
    await syncAgencySelfContact(this.companyRepo.manager, {
      tenantId,
      workspaceId,
    }).catch(() => null);

    return this.getCompany(tenantId, workspaceId);
  }

  async uploadCompanyLogo(
    tenantId: string,
    workspaceId: string,
    file: Express.Multer.File,
  ) {
    const stored = await this.filesService.uploadImageAsset({
      file,
      path: `agency/tenants/${tenantId}/workspaces/${workspaceId}/logo-${Date.now()}.webp`,
      maxDimension: 1024,
    });

    await this.companyRepo.upsert(
      {
        tenantId,
        workspaceId,
        logoUrl: stored.url,
        logoPath: stored.path,
      },
      ['tenantId', 'workspaceId'],
    );
    await syncAgencySelfContact(this.companyRepo.manager, {
      tenantId,
      workspaceId,
    }).catch(() => null);

    return {
      logoUrl: stored.url,
      logoPath: stored.path,
    };
  }

  async uploadCompanyAvatar(
    tenantId: string,
    workspaceId: string,
    file: Express.Multer.File,
  ) {
    const stored = await this.filesService.uploadImageAsset({
      file,
      path: `agency/tenants/${tenantId}/workspaces/${workspaceId}/avatar-${Date.now()}.webp`,
      maxDimension: 512,
    });

    await this.companyRepo.upsert(
      {
        tenantId,
        workspaceId,
        avatarUrl: stored.url,
        avatarPath: stored.path,
      },
      ['tenantId', 'workspaceId'],
    );
    await syncAgencySelfContact(this.companyRepo.manager, {
      tenantId,
      workspaceId,
    }).catch(() => null);

    return {
      avatarUrl: stored.url,
      avatarPath: stored.path,
    };
  }

  async getNotifications(
    tenantId: string,
    workspaceId: string,
    userId: string,
  ) {
    const [workspaceSettings, userPreferences] = await Promise.all([
      this.getWorkspaceNotificationSettings(tenantId, workspaceId),
      this.getUserNotificationPreferences(tenantId, userId),
    ]);

    return {
      workspaceSettings,
      userPreferences,
      history: [],
    };
  }

  async patchNotifications(
    tenantId: string,
    workspaceId: string,
    userId: string,
    dto: PatchAgencyNotificationsDto,
  ) {
    await Promise.all([
      this.workspaceNotificationsRepo.upsert(
        {
          tenantId,
          workspaceId,
          quietHoursEnabled: dto.quietHoursEnabled,
          quietHours: dto.quietHours as never,
          historyLimit: dto.historyLimit,
        },
        ['tenantId', 'workspaceId'],
      ),
      this.userNotificationPreferencesRepo.upsert(
        {
          tenantId,
          userId,
          preferences: dto.preferences as never,
        },
        ['tenantId', 'userId'],
      ),
    ]);

    return this.getNotifications(tenantId, workspaceId, userId);
  }

  async getSecurity(
    tenantId: string,
    userId: string,
    currentSessionId?: string,
  ) {
    const [settings, sessions, trustedDevices, history] = await Promise.all([
      this.getUserSecuritySettings(tenantId, userId),
      this.getUserSessions(tenantId, userId, currentSessionId),
      this.getTrustedDevices(tenantId, userId),
      this.getLoginHistory(tenantId, userId),
    ]);

    return {
      settings,
      sessions,
      trustedDevices,
      history,
      summary: {
        activeSessions: sessions.filter(
          (session) => session.status !== 'expired',
        ).length,
        trustedDevices: trustedDevices.length,
        twoFactorStatus: settings.twoFactorEnabled
          ? 'enabled'
          : settings.twoFactorPending
            ? 'pending'
            : 'disabled',
      },
    };
  }

  async patchSecurity(
    tenantId: string,
    userId: string,
    dto: PatchAgencyUserSecurityDto,
    currentSessionId?: string,
  ) {
    const existing = await this.userSecurityRepo.findOne({
      where: { tenantId, userId },
    });

    await this.userSecurityRepo.upsert(
      {
        tenantId,
        userId,
        currentEmail: existing?.currentEmail ?? '',
        passwordHash: existing?.passwordHash ?? null,
        passwordUpdatedAt: existing?.passwordUpdatedAt ?? null,
        twoFactorEnabled: existing?.twoFactorEnabled ?? false,
        twoFactorMethod: existing?.twoFactorMethod ?? 'authenticator',
        twoFactorSecretEncrypted: existing?.twoFactorSecretEncrypted ?? null,
        twoFactorPendingSecretEncrypted:
          existing?.twoFactorPendingSecretEncrypted ?? null,
        loginAlertsEnabled:
          dto.loginAlertsEnabled ?? existing?.loginAlertsEnabled ?? true,
        trustedDevicesEnabled:
          dto.trustedDevicesEnabled ?? existing?.trustedDevicesEnabled ?? true,
      },
      ['tenantId', 'userId'],
    );

    return this.getSecurity(tenantId, userId, currentSessionId);
  }

  async setupTwoFactor(
    tenantId: string,
    userId: string,
    dto: SetupAgencyTwoFactorDto,
  ) {
    const method = dto.method ?? 'authenticator';
    const existing = await this.userSecurityRepo.findOne({
      where: { tenantId, userId },
    });

    if (method === 'email') {
      const email = existing?.currentEmail;

      if (!email) {
        throw new BadRequestException(
          'No email configured for two-factor setup.',
        );
      }

      await this.sendEmailTwoFactorCode(tenantId, userId, email);

      return {
        method: 'email' as const,
        email,
      };
    }

    const secret = generateSecret();
    const encrypted = this.cryptoService.encrypt(secret);
    const otpauth = generateURI({
      issuer: 'Lyra Agency',
      label: existing?.currentEmail || userId,
      secret,
    });
    const qrCodeDataUrl = await QRCode.toDataURL(otpauth);

    await this.userSecurityRepo.upsert(
      {
        tenantId,
        userId,
        currentEmail: existing?.currentEmail ?? '',
        passwordHash: existing?.passwordHash ?? null,
        passwordUpdatedAt: existing?.passwordUpdatedAt ?? null,
        twoFactorEnabled: existing?.twoFactorEnabled ?? false,
        twoFactorMethod: existing?.twoFactorMethod ?? 'authenticator',
        twoFactorSecretEncrypted: existing?.twoFactorSecretEncrypted ?? null,
        twoFactorPendingSecretEncrypted: encrypted,
        loginAlertsEnabled: existing?.loginAlertsEnabled ?? true,
        trustedDevicesEnabled: existing?.trustedDevicesEnabled ?? true,
      },
      ['tenantId', 'userId'],
    );

    return {
      method: 'authenticator' as const,
      qrCodeDataUrl,
      otpauth,
    };
  }

  async confirmTwoFactor(
    tenantId: string,
    userId: string,
    dto: ConfirmAgencyTwoFactorDto,
    currentSessionId?: string,
  ) {
    const method = dto.method ?? 'authenticator';
    const existing = await this.userSecurityRepo.findOne({
      where: { tenantId, userId },
    });

    if (method === 'email') {
      await this.verifyEmailTwoFactorCode(tenantId, userId, dto.code);

      await this.userSecurityRepo.update(
        { tenantId, userId },
        {
          twoFactorEnabled: true,
          twoFactorMethod: 'email',
          twoFactorSecretEncrypted: null,
          twoFactorPendingSecretEncrypted: null,
        },
      );

      return this.getSecurity(tenantId, userId, currentSessionId);
    }

    const pendingSecret = this.cryptoService.decrypt(
      existing?.twoFactorPendingSecretEncrypted,
    );

    if (!pendingSecret) {
      throw new BadRequestException('No pending two-factor setup.');
    }

    const verification = await verify({
      token: dto.code.trim(),
      secret: pendingSecret,
    });

    if (!verification.valid) {
      throw new BadRequestException('Invalid two-factor code.');
    }

    await this.userSecurityRepo.update(
      { tenantId, userId },
      {
        twoFactorEnabled: true,
        twoFactorMethod: 'authenticator',
        twoFactorSecretEncrypted:
          existing?.twoFactorPendingSecretEncrypted ?? null,
        twoFactorPendingSecretEncrypted: null,
      },
    );

    return this.getSecurity(tenantId, userId, currentSessionId);
  }

  async disableTwoFactor(
    tenantId: string,
    userId: string,
    currentSessionId?: string,
  ) {
    await this.userSecurityRepo.update(
      { tenantId, userId },
      {
        twoFactorEnabled: false,
        twoFactorMethod: 'authenticator',
        twoFactorSecretEncrypted: null,
        twoFactorPendingSecretEncrypted: null,
      },
    );

    return this.getSecurity(tenantId, userId, currentSessionId);
  }

  async revokeSecuritySession(
    tenantId: string,
    userId: string,
    sessionId: string,
    currentSessionId?: string,
  ) {
    if (currentSessionId && sessionId === currentSessionId) {
      throw new BadRequestException('Current session cannot be revoked here.');
    }

    const session = await this.userSessionsRepo.findOne({
      where: { tenantId, userId, id: sessionId },
    });

    if (!session) {
      throw new NotFoundException('Agency user session not found.');
    }

    await this.userSessionsRepo.update(
      { tenantId, userId, id: sessionId },
      {
        status: 'expired',
        revokedAt: new Date(),
      },
    );

    return this.getSecurity(tenantId, userId, currentSessionId);
  }

  async revokeTrustedDevice(
    tenantId: string,
    userId: string,
    deviceId: string,
    currentSessionId?: string,
  ) {
    const device = await this.trustedDevicesRepo.findOne({
      where: {
        tenantId,
        userId,
        id: deviceId,
        surface: 'agency',
        revokedAt: IsNull(),
      },
    });

    if (!device) {
      throw new NotFoundException('Agency trusted device not found.');
    }

    device.revokedAt = new Date();
    await this.trustedDevicesRepo.save(device);

    return this.getSecurity(tenantId, userId, currentSessionId);
  }

  private async findCurrentSessionForDeviceTrust(
    tenantId: string,
    userId: string,
    sessionId?: string,
  ) {
    if (!sessionId) {
      throw new BadRequestException(
        'No active session to identify the device.',
      );
    }

    const session = await this.userSessionsRepo.findOne({
      where: { tenantId, userId, id: sessionId, surface: 'agency' },
    });

    if (!session || !session.deviceFingerprint) {
      throw new BadRequestException('Unable to identify the current device.');
    }

    return session;
  }

  async trustCurrentDevice(
    tenantId: string,
    userId: string,
    currentSessionId?: string,
  ) {
    const session = await this.findCurrentSessionForDeviceTrust(
      tenantId,
      userId,
      currentSessionId,
    );

    const existing = await this.trustedDevicesRepo.findOne({
      where: {
        tenantId,
        userId,
        surface: 'agency',
        deviceFingerprint: session.deviceFingerprint!,
      },
    });

    await this.trustedDevicesRepo.save(
      existing
        ? {
            ...existing,
            deviceName: session.deviceName,
            userAgent: session.userAgent,
            ipAddress: session.ipAddress,
            location: session.location,
            trustedAt: new Date(),
            lastUsedAt: new Date(),
            revokedAt: null,
          }
        : this.trustedDevicesRepo.create({
            tenantId,
            userId,
            surface: 'agency',
            deviceFingerprint: session.deviceFingerprint,
            deviceName: session.deviceName,
            userAgent: session.userAgent,
            ipAddress: session.ipAddress,
            location: session.location,
            trustedAt: new Date(),
            lastUsedAt: new Date(),
            revokedAt: null,
          }),
    );

    return this.getSecurity(tenantId, userId, currentSessionId);
  }

  async declineDeviceTrust(
    tenantId: string,
    userId: string,
    currentSessionId?: string,
  ) {
    const session = await this.findCurrentSessionForDeviceTrust(
      tenantId,
      userId,
      currentSessionId,
    );

    const existing = await this.trustedDevicesRepo.findOne({
      where: {
        tenantId,
        userId,
        surface: 'agency',
        deviceFingerprint: session.deviceFingerprint!,
      },
    });

    if (!existing) {
      await this.trustedDevicesRepo.save(
        this.trustedDevicesRepo.create({
          tenantId,
          userId,
          surface: 'agency',
          deviceFingerprint: session.deviceFingerprint,
          deviceName: session.deviceName,
          userAgent: session.userAgent,
          ipAddress: session.ipAddress,
          location: session.location,
          trustedAt: null,
          lastUsedAt: null,
          revokedAt: new Date(),
        }),
      );
    }

    return { success: true };
  }

  async getWorkspaceSecurity(tenantId: string, workspaceId: string) {
    return (
      (await this.workspaceSecurityRepo.findOne({
        where: { tenantId, workspaceId },
      })) ??
      this.workspaceSecurityRepo.create({
        tenantId,
        workspaceId,
        emailDomain: this.getAgencyEmailDomain(),
        emailTemplates: this.getDefaultSecurityEmailTemplates(),
      })
    );
  }

  async patchWorkspaceSecurity(
    tenantId: string,
    workspaceId: string,
    dto: PatchAgencySecurityDto,
  ) {
    await this.workspaceSecurityRepo.upsert(
      {
        tenantId,
        workspaceId,
        ...dto,
        emailTemplates: dto.emailTemplates as never,
      },
      ['tenantId', 'workspaceId'],
    );

    return this.getWorkspaceSecurity(tenantId, workspaceId);
  }

  async getApps(tenantId: string, workspaceId: string) {
    return (
      (await this.appsRepo.findOne({ where: { tenantId, workspaceId } })) ??
      this.appsRepo.create({
        tenantId,
        workspaceId,
        apps: AGENCY_APP_KEYS.map((appKey) => ({
          appKey,
          enabled: true,
        })),
      })
    );
  }

  async patchApps(
    tenantId: string,
    workspaceId: string,
    dto: PatchAgencyAppsDto,
  ) {
    return this.updateWorkspaceApps(tenantId, workspaceId, (current) => {
      const incomingKeys = new Set(dto.apps.map((app) => app?.appKey));
      const currentByKey = new Map(current.map((app) => [app?.appKey, app]));
      return [
        ...current.filter((app) =>
          typeof app?.appKey === 'string' &&
          (TOGGLABLE_APPS.includes(app.appKey) || SIDEBAR_ADDONS.includes(app.appKey)) &&
          !incomingKeys.has(app.appKey),
        ),
        ...dto.apps.map((app) => ({
          ...currentByKey.get(app?.appKey),
          ...app,
        })),
      ];
    });
  }

  async getAppAvailability(tenantId: string, workspaceId: string) {
    const { apps } = await this.getApps(tenantId, workspaceId);
    return this.serializeAppAvailability(apps ?? []);
  }

  async patchAppAvailability(
    tenantId: string,
    workspaceId: string,
    appKey: string,
    dto: PatchAgencyAppAvailabilityDto,
  ) {
    const changes: PatchAgencyAppAvailabilityDto = {};
    if (typeof dto.enabled === 'boolean' && TOGGLABLE_APPS.includes(appKey)) {
      changes.enabled = dto.enabled;
    }
    if (
      typeof dto.menuVisible === 'boolean' &&
      SIDEBAR_ADDONS.includes(appKey)
    ) {
      changes.menuVisible = dto.menuVisible;
    }
    if (
      Object.keys(changes).length === 0 ||
      (dto.enabled !== undefined && changes.enabled === undefined) ||
      (dto.menuVisible !== undefined && changes.menuVisible === undefined)
    ) {
      throw new BadRequestException('Invalid app availability change.');
    }

    const settings = await this.updateWorkspaceApps(tenantId, workspaceId, (apps) =>
      apps.some((app) => app?.appKey === appKey)
        ? apps.map((app) =>
            app?.appKey === appKey ? { ...app, ...changes } : app,
          )
        : [...apps, { appKey, ...changes }],
    );
    return this.serializeAppAvailability(settings.apps);
  }

  private updateWorkspaceApps(
    tenantId: string,
    workspaceId: string,
    update: (apps: Array<Record<string, unknown>>) => Array<Record<string, unknown>>,
  ) {
    return this.appsRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(AgencyWorkspaceAppsSettingsEntity);
      const scope = { tenantId, workspaceId };
      await repo
        .createQueryBuilder()
        .insert()
        .values({
          ...scope,
          apps: AGENCY_APP_KEYS.map((appKey) => ({ appKey, enabled: true })),
        })
        .orIgnore()
        .execute();
      const settings = await repo.findOneOrFail({
        where: scope,
        lock: { mode: 'pessimistic_write' },
      });
      settings.apps = update(settings.apps ?? []);
      return repo.save(settings);
    });
  }

  private serializeAppAvailability(apps: Array<Record<string, unknown>>) {
    return Object.fromEntries(
      apps
        .filter(
          (app) =>
            typeof app?.appKey === 'string' &&
            (TOGGLABLE_APPS.includes(app.appKey) ||
              SIDEBAR_ADDONS.includes(app.appKey)),
        )
        .map(({ appKey, enabled, menuVisible }) => [
          appKey,
          {
            enabled:
              !TOGGLABLE_APPS.includes(String(appKey)) || enabled !== false,
            menuVisible:
              !SIDEBAR_ADDONS.includes(String(appKey)) || menuVisible === true,
          },
        ]),
    );
  }

  async getEmail(tenantId: string, workspaceId: string) {
    const entity =
      (await this.emailRepo.findOne({ where: { tenantId, workspaceId } })) ??
      this.emailRepo.create({
        tenantId,
        workspaceId,
        provider: 'smtp_imap',
        fromName: '',
        fromEmail: null,
        replyToEmail: null,
        smtpHost: null,
        smtpPort: null,
        smtpSecure: true,
        smtpUser: null,
        smtpPasswordEncrypted: null,
        imapHost: null,
        imapPort: null,
        imapSecure: true,
        imapUser: null,
        imapPasswordEncrypted: null,
        status: 'not_configured',
      });

    return this.serializeEmailSettings(entity);
  }

  async patchEmail(
    tenantId: string,
    workspaceId: string,
    dto: PatchAgencyEmailDto,
  ) {
    const existing = await this.emailRepo.findOne({
      where: { tenantId, workspaceId },
    });

    const smtpPassword = this.normalizeNullableString(dto.smtpPassword);
    const imapPassword = this.normalizeNullableString(dto.imapPassword);
    const smtpHost = this.normalizeNullableString(dto.smtpHost);
    const imapHost = this.normalizeNullableString(dto.imapHost);
    const fromEmail = this.normalizeNullableString(dto.fromEmail);
    const replyToEmail = this.normalizeNullableString(dto.replyToEmail);

    await this.emailRepo.upsert(
      {
        tenantId,
        workspaceId,
        provider: dto.provider ?? existing?.provider ?? 'smtp_imap',
        fromName: dto.fromName ?? existing?.fromName ?? '',
        fromEmail,
        replyToEmail,
        smtpHost,
        smtpPort: dto.smtpPort ?? existing?.smtpPort ?? null,
        smtpSecure: dto.smtpSecure ?? existing?.smtpSecure ?? true,
        smtpUser: this.normalizeNullableString(dto.smtpUser),
        smtpPasswordEncrypted: smtpPassword
          ? this.cryptoService.encrypt(smtpPassword)
          : (existing?.smtpPasswordEncrypted ?? null),
        imapHost,
        imapPort: dto.imapPort ?? existing?.imapPort ?? null,
        imapSecure: dto.imapSecure ?? existing?.imapSecure ?? true,
        imapUser: this.normalizeNullableString(dto.imapUser),
        imapPasswordEncrypted: imapPassword
          ? this.cryptoService.encrypt(imapPassword)
          : (existing?.imapPasswordEncrypted ?? null),
        status:
          dto.status ??
          this.resolveEmailStatus({
            fromEmail,
            smtpHost,
            imapHost,
            existingStatus: existing?.status,
          }),
      },
      ['tenantId', 'workspaceId'],
    );

    return this.getEmail(tenantId, workspaceId);
  }

  async getFinance(tenantId: string, workspaceId: string) {
    const scope = { tenantId, workspaceId };
    const manager = this.financeRepo.manager;
    const invoiceSequenceYear = new Date().getUTCFullYear();
    const [legacy, settings, fiscal, invoice] = await Promise.all([
      this.financeRepo.findOneBy(scope),
      manager.findOneBy(FinanceSetting, scope),
      manager.findOneBy(FinanceFiscalProfile, scope),
      manager.findOneBy(FinanceDocumentSequence, {
        ...scope,
        periodYear: invoiceSequenceYear,
        documentType: FinanceDocumentType.Invoice,
      }),
    ]);
    const defaults = this.serializeFinanceSettings(
      legacy ?? this.financeRepo.create(scope),
    );
    const paymentDays = settings?.defaultPaymentTermsDays;
    return {
      ...defaults,
      country:
        settings?.fiscalCountry ?? fiscal?.fiscalCountry ?? defaults.country,
      currency: settings?.baseCurrency ?? defaults.currency,
      fiscalRegime: fiscal?.brazilTaxRegime ?? defaults.fiscalRegime,
      invoicePrefix:
        invoice?.prefix ?? (legacy ? defaults.invoicePrefix : 'INV'),
      nextInvoiceNumber: invoice?.nextNumber ?? defaults.nextInvoiceNumber,
      invoiceSequenceYear,
      defaultPaymentTerms:
        paymentDays == null
          ? defaults.defaultPaymentTerms
          : paymentDays === 0
            ? 'À vista'
            : `${paymentDays} dias`,
    };
  }

  async patchFinance(
    tenantId: string,
    workspaceId: string,
    dto: PatchAgencyFinanceDto,
    actor: { userId: string; role?: string },
  ) {
    const scope = { tenantId, workspaceId };
    const periodYear = new Date().getUTCFullYear();
    if (
      dto.invoiceSequenceYear !== undefined &&
      dto.invoiceSequenceYear !== periodYear
    ) {
      throw new ConflictException(
        'O ano da sequência mudou. Atualize a página e tente novamente.',
      );
    }
    const currency = dto.currency.trim().toUpperCase();
    const country = dto.country.trim().toUpperCase();
    const terms = dto.defaultPaymentTerms.trim();
    const paymentDays = /^à vista$/i.test(terms)
      ? 0
      : Number(/^(\d+) dias?$/i.exec(terms)?.[1]);
    const fiscalRegime = Object.values(FinanceBrazilTaxRegime).find(
      (value) => value === dto.fiscalRegime,
    );
    if (
      !/^[A-Z]{3}$/.test(currency) ||
      !/^[A-Z]{2}$/.test(country) ||
      !Number.isInteger(paymentDays) ||
      paymentDays < 0 ||
      paymentDays > 2147483647
    ) {
      throw new BadRequestException(
        'Informe país, moeda e prazo de pagamento válidos.',
      );
    }
    // F0.5-A (FIS-PERM): this route is open to the Admin (billing); the tax
    // regime belongs to the fiscal profile, which stays with the Owner.
    if (fiscalRegime) {
      const current = await this.financeRepo.manager.findOneBy(
        FinanceFiscalProfile,
        scope,
      );
      if (
        (current?.brazilTaxRegime ?? FinanceBrazilTaxRegime.None) !==
          fiscalRegime &&
        !(await this.platformPermissionService.can(
          {
            tenantId,
            workspaceId,
            userId: actor.userId,
            role: actor.role ?? '',
          },
          'agency.finance.fiscal.manage.owner_only',
        ))
      )
        throw new ForbiddenException(
          'Só o Owner altera o regime tributário do perfil fiscal.',
        );
    }

    await this.financeRepo.manager.transaction(async (manager) => {
      await manager.upsert(
        FinanceSetting,
        {
          ...scope,
          baseCurrency: currency,
          fiscalCountry: country,
          defaultPaymentTermsDays: paymentDays,
        },
        ['tenantId', 'workspaceId'],
      );
      await manager.upsert(
        FinanceFiscalProfile,
        {
          ...scope,
          fiscalCountry: country,
          ...(fiscalRegime
            ? {
                brazilTaxRegime: fiscalRegime,
                isSimplesNacional:
                  fiscalRegime === FinanceBrazilTaxRegime.Mei ||
                  fiscalRegime === FinanceBrazilTaxRegime.SimplesNacional ||
                  fiscalRegime === FinanceBrazilTaxRegime.SimplesNacionalExcess,
              }
            : {}),
        },
        ['tenantId', 'workspaceId'],
      );

      const invoiceScope = {
        ...scope,
        periodYear,
        documentType: FinanceDocumentType.Invoice,
      };
      const sequenceRepo = manager.getRepository(FinanceDocumentSequence);
      const { expectedNextInvoiceNumber } = dto;
      const prefix = dto.invoicePrefix.trim() || 'INV';
      await sequenceRepo
        .createQueryBuilder()
        .insert()
        .values({
          ...invoiceScope,
          prefix,
          nextNumber: expectedNextInvoiceNumber ?? dto.nextInvoiceNumber,
        })
        .orIgnore()
        .execute();
      const sequence = await sequenceRepo.findOneOrFail({
        where: invoiceScope,
        lock: { mode: 'pessimistic_write' },
      });
      const changeNextNumber =
        expectedNextInvoiceNumber === undefined ||
        dto.nextInvoiceNumber !== expectedNextInvoiceNumber;
      if (
        changeNextNumber &&
        expectedNextInvoiceNumber !== undefined &&
        sequence.nextNumber !== expectedNextInvoiceNumber
      ) {
        throw new ConflictException(
          'A sequência de faturas mudou. Atualize a página e tente novamente.',
        );
      }
      const nextNumber = changeNextNumber
        ? dto.nextInvoiceNumber
        : sequence.nextNumber;
      if (sequence.prefix !== prefix || sequence.nextNumber !== nextNumber) {
        await sequenceRepo.update(sequence.id, { prefix, nextNumber });
      }

      await manager.upsert(
        AgencyWorkspaceFinanceSettingsEntity,
        {
          ...scope,
          settings: {
            taxDocumentType: dto.taxDocumentType,
            taxDocument: dto.taxDocument ?? null,
            defaultLateFee: dto.defaultLateFee,
            defaultMonthlyInterest: dto.defaultMonthlyInterest,
            billingEmail: dto.billingEmail ?? null,
            fiscalEmail: dto.fiscalEmail ?? null,
          } as never,
        },
        ['tenantId', 'workspaceId'],
      );
    });

    return this.getFinance(tenantId, workspaceId);
  }

  async getSubscriptions(tenantId: string, workspaceId: string) {
    return (
      (await this.subscriptionsRepo.findOne({
        where: { tenantId, workspaceId },
      })) ?? this.subscriptionsRepo.create({ tenantId, workspaceId })
    );
  }

  async getAdvanced(tenantId: string, workspaceId: string) {
    return (
      (await this.advancedRepo.findOne({ where: { tenantId, workspaceId } })) ??
      this.advancedRepo.create({ tenantId, workspaceId })
    );
  }

  async patchAdvanced(
    tenantId: string,
    workspaceId: string,
    dto: PatchAgencyAdvancedDto,
  ) {
    await this.advancedRepo.upsert(
      { tenantId, workspaceId, ...dto, settings: dto.settings as never },
      ['tenantId', 'workspaceId'],
    );

    return this.getAdvanced(tenantId, workspaceId);
  }

  async getIntegrations(tenantId: string, workspaceId: string) {
    return this.integrationsRepo.find({
      where: { tenantId, workspaceId },
      order: { category: 'ASC', sidebarOrder: 'ASC', itemId: 'ASC' },
    });
  }

  async patchIntegrations(
    tenantId: string,
    workspaceId: string,
    dto: PatchAgencyIntegrationsDto,
  ) {
    for (const item of dto.items) {
      await this.integrationsRepo.upsert(
        {
          tenantId,
          workspaceId,
          ...item,
          sidebarOrder: item.sidebarOrder ?? null,
        },
        ['workspaceId', 'itemId'],
      );
    }

    return this.getIntegrations(tenantId, workspaceId);
  }

  async getWorkspaceUsers(
    tenantId: string,
    workspaceId: string,
    userId?: string,
  ) {
    let users = await this.workspaceUsersRepo.find({
      where: { tenantId, workspaceId },
      order: { createdAt: 'ASC' },
    });

    if (users.length === 0 && userId) {
      const owner = await this.workspaceUsersRepo.save(
        this.workspaceUsersRepo.create({
          tenantId,
          workspaceId,
          userId,
          name: 'Workspace Owner',
          email: 'owner@lyrasuite.com',
          role: 'owner',
          status: 'active',
          lastAccess: 'Agora',
        }),
      );

      await this.permissionsRepo.save(
        AGENCY_APP_KEYS.map((appKey) =>
          this.permissionsRepo.create({
            tenantId,
            workspaceId,
            workspaceUserId: owner.id,
            appKey,
            access: 'full',
          }),
        ),
      );

      users = await this.workspaceUsersRepo.find({
        where: { tenantId, workspaceId },
        order: { createdAt: 'ASC' },
      });
    }

    const userIds = users
      .map((user) => user.userId)
      .filter((id): id is string => Boolean(id));
    const profiles =
      userIds.length > 0
        ? await this.profileRepo.find({
            where: {
              tenantId,
              userId: In(userIds),
            },
          })
        : [];
    const profileByUserId = new Map(
      profiles.map((profile) => [profile.userId, profile]),
    );

    const clientProducts =
      await this.platformPermissionService.listUsersClientProductAccess(
        tenantId,
        workspaceId,
        userIds,
      );

    return Promise.all(
      users.map(async (user) => {
        const permissions = await this.permissionsRepo.find({
          where: { tenantId, workspaceId, workspaceUserId: user.id },
          order: { appKey: 'ASC' },
        });

        return {
          ...user,
          avatarUrl: user.userId
            ? (profileByUserId.get(user.userId)?.avatarUrl ?? null)
            : null,
          avatarPath: user.userId
            ? (profileByUserId.get(user.userId)?.avatarPath ?? null)
            : null,
          permissions,
          // Resolved levels (role defaults + stored rows) for the access editor.
          moduleAccess: resolveModuleAccess(
            user.role as PlatformRoleKey,
            permissions,
            { maskBlockedAgency: false },
          ),
          clientProducts: clientProducts
            .filter((grant) => grant.userId === user.userId)
            .map(({ clientId, productKey }) => ({ clientId, productKey })),
          hasCustomPermissions: permissions.some((row) =>
            ACCESS_KEYS.includes(row.appKey),
          ),
        };
      }),
    );
  }

  async inviteWorkspaceUser(
    tenantId: string,
    workspaceId: string,
    dto: InviteAgencyWorkspaceUserDto,
  ) {
    await this.agencyAuthService.sendWorkspaceInvitation(
      tenantId,
      workspaceId,
      dto,
    );
    return this.getWorkspaceUsers(tenantId, workspaceId);
  }

  async getPermissionMatrix(tenantId: string, workspaceId: string) {
    const [appsSettings, users] = await Promise.all([
      this.getApps(tenantId, workspaceId),
      this.getWorkspaceUsers(tenantId, workspaceId),
    ]);
    const appKeys = Array.from(
      new Set([
        ...AGENCY_APP_KEYS,
        ...users.flatMap((user) =>
          user.permissions.map((permission) => permission.appKey),
        ),
      ]),
    );
    const storedMatrix = this.readPermissionMatrixFromApps(
      appsSettings.apps ?? [],
    );
    const matrix = Object.fromEntries(
      appKeys.map((appKey) => [
        appKey,
        Object.fromEntries(
          AGENCY_WORKSPACE_ROLES.map((role) => {
            if (role === 'owner') {
              return [role, 'full'];
            }

            const storedAccess = storedMatrix[appKey]?.[role];
            if (storedAccess) {
              return [role, storedAccess];
            }

            const userWithRole = users.find((user) => user.role === role);
            const permission = userWithRole?.permissions.find(
              (item) => item.appKey === appKey,
            );

            return [role, permission?.access ?? 'blocked'];
          }),
        ),
      ]),
    ) as AgencyPermissionMatrix;

    return {
      appKeys,
      matrix,
    };
  }

  async patchPermissionMatrix(
    tenantId: string,
    workspaceId: string,
    dto: PatchAgencyPermissionMatrixDto,
  ) {
    const normalizedMatrix = this.normalizePermissionMatrix(dto.matrix);
    const appKeys = Array.from(
      new Set([...AGENCY_APP_KEYS, ...Object.keys(normalizedMatrix)]),
    );
    await this.updateWorkspaceApps(tenantId, workspaceId, (apps) => {
      const appsByKey = new Map(
        apps
          .filter((item) => typeof item?.appKey === 'string')
          .map((item) => [String(item.appKey), item]),
      );
      return [
          ...[...appsByKey.values()].filter(
            (app) => !appKeys.includes(String(app.appKey)),
          ),
          ...appKeys.map((appKey) => ({
            ...(appsByKey.get(appKey) ?? { appKey, enabled: true }),
            appKey,
            permissionsByRole: normalizedMatrix[appKey],
          })),
      ];
    });

    const users = await this.workspaceUsersRepo.find({
      where: { tenantId, workspaceId },
    });

    for (const user of users.filter((item) => item.role !== 'owner')) {
      for (const appKey of appKeys) {
        await this.permissionsRepo.upsert(
          {
            tenantId,
            workspaceId,
            workspaceUserId: user.id,
            appKey,
            access: normalizedMatrix[appKey]?.[user.role] ?? 'blocked',
          },
          ['workspaceUserId', 'appKey'],
        );
      }
    }

    const [nextUsers, nextMatrix] = await Promise.all([
      this.getWorkspaceUsers(tenantId, workspaceId),
      this.getPermissionMatrix(tenantId, workspaceId),
    ]);

    return {
      users: nextUsers,
      permissionMatrix: nextMatrix,
    };
  }

  async patchWorkspaceUserAccess(
    tenantId: string,
    workspaceId: string,
    workspaceUserId: string,
    dto: PatchAgencyWorkspaceUserAccessDto,
    actorUserId?: string,
  ) {
    if (dto.role === 'owner') {
      throw new ForbiddenException('Ownership cannot be transferred.');
    }

    await this.workspaceUsersRepo.manager.transaction(async (manager) => {
      const user = await manager.findOne(AgencyWorkspaceUserEntity, {
        where: { tenantId, workspaceId, id: workspaceUserId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) {
        throw new NotFoundException('Agency workspace user not found.');
      }
      if (user.role === 'owner') {
        throw new ForbiddenException(
          'Owner access cannot be changed through this endpoint.',
        );
      }

      const userId =
        user.userId ?? (user.status === 'invited' ? randomUUID() : null);
      await manager.update(AgencyWorkspaceUserEntity, user.id, {
        role: dto.role,
        userId,
      });

      const rows = [
        ...new Map(dto.permissions.map((item) => [item.appKey, item])).values(),
      ];
      await manager.delete(AgencyWorkspaceUserPermissionEntity, {
        tenantId,
        workspaceId,
        workspaceUserId,
      });
      if (rows.length > 0) {
        await manager.insert(
          AgencyWorkspaceUserPermissionEntity,
          rows.map((permission) => ({
            tenantId,
            workspaceId,
            workspaceUserId,
            ...permission,
          })),
        );
      }

      if (dto.clientProducts && userId) {
        const levels = resolveModuleAccess(dto.role as PlatformRoleKey, rows);
        await this.platformPermissionService.replaceUserClientProductAccess(
          {
            tenantId,
            workspaceId,
            userId,
            actorUserId: actorUserId ?? null,
            grants: dto.clientProducts,
            levels: { leadflow: levels.leadflow, social: levels.social },
          },
          manager,
        );
      }
    });

    this.platformPermissionService.invalidateModuleAccess();
    return this.getWorkspaceUsers(tenantId, workspaceId);
  }

  getPermissionFunctionalGroups() {
    return getPermissionFunctionalGroups().map((group) => ({
      key: group.key,
      label: group.label,
      description: group.description,
      permissions: group.permissionKeys.map((permissionKey) => {
        const definition = getPermissionDefinition(permissionKey);

        return {
          key: permissionKey,
          roles: definition?.roles ?? [],
          isDangerous: definition?.isDangerous ?? false,
          riskLevel: definition?.riskLevel ?? null,
        };
      }),
    }));
  }

  async getWorkspaceUserPermissions(
    tenantId: string,
    workspaceId: string,
    workspaceUserId: string,
  ) {
    const user = await this.workspaceUsersRepo.findOne({
      where: { tenantId, workspaceId, id: workspaceUserId },
    });

    if (!user) {
      throw new NotFoundException('Agency workspace user not found.');
    }

    if (!user.userId) {
      return {
        workspaceUserId: user.id,
        role: user.role,
        pendingAcceptance: true,
        effectivePermissions: [] as string[],
        dangerousPermissions: [] as string[],
        overrides: [] as Array<{
          permissionKey: string;
          enabled: boolean;
          reason: string | null;
          expiresAt: Date | null;
          createdAt: Date;
        }>,
      };
    }

    const effective =
      await this.platformPermissionService.getEffectivePermissions({
        tenantId,
        workspaceId,
        userId: user.userId,
        role: user.role,
      });

    const dangerousKeys = new Set(getDangerousPermissionKeys());
    const overrides =
      await this.platformPermissionService.listUserPermissionOverrides(
        tenantId,
        user.userId,
        workspaceId,
      );

    return {
      workspaceUserId: user.id,
      role: user.role,
      pendingAcceptance: false,
      effectivePermissions: [...effective].sort(),
      dangerousPermissions: [...effective]
        .filter((key) => dangerousKeys.has(key))
        .sort(),
      overrides: overrides.map((override) => ({
        permissionKey: override.permissionKey,
        enabled: override.enabled,
        reason: override.reason,
        expiresAt: override.expiresAt,
        createdAt: override.createdAt,
      })),
    };
  }

  async addWorkspaceUserPermissionOverride(
    tenantId: string,
    workspaceId: string,
    workspaceUserId: string,
    actorUserId: string,
    dto: PatchAgencyUserPermissionOverrideDto,
  ) {
    const user = await this.workspaceUsersRepo.findOne({
      where: { tenantId, workspaceId, id: workspaceUserId },
    });

    if (!user) {
      throw new NotFoundException('Agency workspace user not found.');
    }

    if (!user.userId) {
      throw new BadRequestException(
        'This user has not accepted the invitation yet.',
      );
    }

    if (user.role === 'owner') {
      throw new ForbiddenException(
        'The Owner already holds every permission; overrides do not apply.',
      );
    }

    await this.platformPermissionService.addUserPermissionOverride({
      tenantId,
      workspaceId,
      userId: user.userId,
      permissionKey: dto.permissionKey,
      enabled: dto.enabled,
      reason: dto.reason,
      actorUserId,
    });

    return this.getWorkspaceUserPermissions(
      tenantId,
      workspaceId,
      workspaceUserId,
    );
  }

  async removeWorkspaceUserPermissionOverride(
    tenantId: string,
    workspaceId: string,
    workspaceUserId: string,
    permissionKey: string,
    actorUserId: string,
  ) {
    const user = await this.workspaceUsersRepo.findOne({
      where: { tenantId, workspaceId, id: workspaceUserId },
    });

    if (!user) {
      throw new NotFoundException('Agency workspace user not found.');
    }

    if (!user.userId) {
      throw new BadRequestException(
        'This user has not accepted the invitation yet.',
      );
    }

    await this.platformPermissionService.removeUserPermissionOverride({
      tenantId,
      workspaceId,
      userId: user.userId,
      permissionKey,
      actorUserId,
    });

    return this.getWorkspaceUserPermissions(
      tenantId,
      workspaceId,
      workspaceUserId,
    );
  }

  async deactivateWorkspaceUser(
    tenantId: string,
    workspaceId: string,
    workspaceUserId: string,
  ) {
    const user = await this.workspaceUsersRepo.findOne({
      where: { tenantId, workspaceId, id: workspaceUserId },
    });

    if (!user) {
      throw new NotFoundException('Agency workspace user not found.');
    }

    if (user.role === 'owner') {
      throw new BadRequestException(
        'Agency workspace owner cannot be revoked.',
      );
    }

    await this.workspaceUsersRepo.update(
      { tenantId, workspaceId, id: workspaceUserId },
      { status: 'inactive' },
    );

    return this.getWorkspaceUsers(tenantId, workspaceId);
  }

  /**
   * Undoes a deactivation. Someone who already set a password goes back to
   * `active`; someone who never accepted the invitation goes back to `invited`
   * so the Admin can resend it.
   */
  async reactivateWorkspaceUser(
    tenantId: string,
    workspaceId: string,
    workspaceUserId: string,
  ) {
    const user = await this.workspaceUsersRepo.findOne({
      where: { tenantId, workspaceId, id: workspaceUserId },
    });
    if (!user) {
      throw new NotFoundException('Agency workspace user not found.');
    }
    if (user.status !== 'inactive') {
      throw new BadRequestException('Only inactive users can be reactivated.');
    }

    const hasAccount = user.userId
      ? await this.userSecurityRepo.existsBy({ tenantId, userId: user.userId })
      : false;
    await this.workspaceUsersRepo.update(
      { tenantId, workspaceId, id: workspaceUserId },
      hasAccount
        ? { status: 'active' }
        : { status: 'invited', lastAccess: 'Convite pendente' },
    );

    return this.getWorkspaceUsers(tenantId, workspaceId);
  }

  /**
   * Cancels an invitation that was never accepted: removes the pending user,
   * its access rows and any open invitation link.
   */
  async cancelWorkspaceInvitation(
    tenantId: string,
    workspaceId: string,
    workspaceUserId: string,
    actorUserId?: string,
  ) {
    await this.workspaceUsersRepo.manager.transaction(async (manager) => {
      const user = await manager.findOne(AgencyWorkspaceUserEntity, {
        where: { tenantId, workspaceId, id: workspaceUserId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!user) {
        throw new NotFoundException('Agency workspace user not found.');
      }
      if (user.role === 'owner') {
        throw new BadRequestException('Agency workspace owner cannot be removed.');
      }
      const hasAccount = user.userId
        ? await manager.existsBy(AgencyUserSecuritySettingsEntity, {
            tenantId,
            userId: user.userId,
          })
        : false;
      if (hasAccount || user.status === 'active') {
        throw new BadRequestException(
          'Este usuário já aceitou o convite. Use Desativar.',
        );
      }

      if (user.userId) {
        await manager.update(
          AgencyPasswordResetEntity,
          { tenantId, userId: user.userId, usedAt: IsNull() },
          { usedAt: new Date() },
        );
        await this.platformPermissionService.replaceUserClientProductAccess(
          {
            tenantId,
            workspaceId,
            userId: user.userId,
            actorUserId: actorUserId ?? null,
            grants: [],
            levels: {},
          },
          manager,
        );
      }
      await manager.delete(AgencyWorkspaceUserPermissionEntity, {
        tenantId,
        workspaceId,
        workspaceUserId,
      });
      await manager.delete(AgencyWorkspaceUserEntity, { id: user.id });
    });

    this.platformPermissionService.invalidateModuleAccess();
    return this.getWorkspaceUsers(tenantId, workspaceId);
  }

  private serializeEmailSettings(entity: AgencyWorkspaceEmailSettingsEntity) {
    return {
      id: entity.id,
      tenantId: entity.tenantId,
      workspaceId: entity.workspaceId,
      provider: entity.provider,
      fromName: entity.fromName,
      fromEmail: entity.fromEmail,
      replyToEmail: entity.replyToEmail,
      smtpHost: entity.smtpHost,
      smtpPort: entity.smtpPort,
      smtpSecure: entity.smtpSecure,
      smtpUser: entity.smtpUser,
      smtpConfigured: Boolean(entity.smtpPasswordEncrypted),
      imapHost: entity.imapHost,
      imapPort: entity.imapPort,
      imapSecure: entity.imapSecure,
      imapUser: entity.imapUser,
      imapConfigured: Boolean(entity.imapPasswordEncrypted),
      status: entity.status,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    };
  }

  private resolveEmailStatus(input: {
    fromEmail: string | null;
    smtpHost: string | null;
    imapHost: string | null;
    existingStatus?: string;
  }) {
    if (input.fromEmail || input.smtpHost || input.imapHost) {
      return 'configured';
    }

    return input.existingStatus ?? 'not_configured';
  }

  private serializeFinanceSettings(
    entity: AgencyWorkspaceFinanceSettingsEntity,
  ) {
    const settings = entity.settings ?? {};

    return {
      id: entity.id,
      tenantId: entity.tenantId,
      workspaceId: entity.workspaceId,
      country: entity.country ?? 'BR',
      currency: entity.currency ?? 'BRL',
      taxDocumentType: this.readStringSetting(
        settings,
        'taxDocumentType',
        'CNPJ',
      ),
      taxDocument: this.readNullableStringSetting(settings, 'taxDocument'),
      fiscalRegime: this.readNullableStringSetting(settings, 'fiscalRegime'),
      invoicePrefix: this.readStringSetting(settings, 'invoicePrefix', 'LA'),
      nextInvoiceNumber: this.readNumberSetting(
        settings,
        'nextInvoiceNumber',
        1,
      ),
      defaultPaymentTerms: this.readStringSetting(
        settings,
        'defaultPaymentTerms',
        '7 dias',
      ),
      defaultLateFee: this.readNumberSetting(settings, 'defaultLateFee', 2),
      defaultMonthlyInterest: this.readNumberSetting(
        settings,
        'defaultMonthlyInterest',
        1,
      ),
      billingEmail: this.readNullableStringSetting(settings, 'billingEmail'),
      fiscalEmail: this.readNullableStringSetting(settings, 'fiscalEmail'),
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    };
  }

  private normalizeNullableString(value: string | null | undefined) {
    if (typeof value !== 'string') {
      return null;
    }

    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
  }

  private readStringSetting(
    settings: Record<string, unknown>,
    key: string,
    fallback: string,
  ) {
    const value = settings[key];
    return typeof value === 'string' && value.trim() ? value : fallback;
  }

  private readNullableStringSetting(
    settings: Record<string, unknown>,
    key: string,
  ) {
    const value = settings[key];
    return typeof value === 'string' && value.trim() ? value : null;
  }

  private readNumberSetting(
    settings: Record<string, unknown>,
    key: string,
    fallback: number,
  ) {
    const value = settings[key];

    if (typeof value === 'number' && Number.isFinite(value)) {
      return value;
    }

    if (typeof value === 'string') {
      const parsed = Number(value);
      return Number.isFinite(parsed) ? parsed : fallback;
    }

    return fallback;
  }

  private isPermissionAccess(
    value: unknown,
  ): value is AgencyPermissionAccessValue {
    return value === 'full' || value === 'partial' || value === 'blocked';
  }

  private readPermissionMatrixFromApps(apps: Array<Record<string, unknown>>) {
    const matrix: Record<
      string,
      Partial<Record<AgencyWorkspaceRoleKey, AgencyPermissionAccessValue>>
    > = {};

    for (const app of apps) {
      const appKey = typeof app.appKey === 'string' ? app.appKey : null;
      const permissionsByRole = app.permissionsByRole;

      if (
        !appKey ||
        !permissionsByRole ||
        typeof permissionsByRole !== 'object' ||
        Array.isArray(permissionsByRole)
      ) {
        continue;
      }

      matrix[appKey] = {};

      for (const role of AGENCY_WORKSPACE_ROLES) {
        const access = (permissionsByRole as Record<string, unknown>)[role];

        if (this.isPermissionAccess(access)) {
          matrix[appKey][role] = access;
        }
      }
    }

    return matrix;
  }

  private normalizePermissionMatrix(
    matrix: Record<string, Record<string, unknown>>,
  ) {
    const normalized: AgencyPermissionMatrix = {};

    for (const appKey of Object.keys(matrix)) {
      normalized[appKey] = {
        owner: 'full',
        admin: this.isPermissionAccess(matrix[appKey]?.admin)
          ? matrix[appKey].admin
          : 'blocked',
        manager: this.isPermissionAccess(matrix[appKey]?.manager)
          ? matrix[appKey].manager
          : 'blocked',
        member: this.isPermissionAccess(matrix[appKey]?.member)
          ? matrix[appKey].member
          : 'blocked',
      };
    }

    return normalized;
  }

  /**
   * A message to a lead, from the agency's own mailbox (/settings/email), in
   * the agency's frame (logo, primary color, site). Without that mailbox it
   * refuses instead of falling back to the Lyra sender.
   */
  async sendWorkspaceEmail(
    tenantId: string,
    workspaceId: string,
    message: {
      to: string;
      subject: string;
      html: string;
      senderUserId: string;
      includeWhatsapp: boolean;
    },
  ): Promise<{ fromEmail: string }> {
    const bodyHtml = sanitizeEmailHtml(message.html);
    if (!emailHtmlToText(bodyHtml) && !/<img\s/i.test(bodyHtml)) {
      throw new BadRequestException('Escreva a mensagem do e-mail.');
    }

    const override = await this.getEmailTransportOverride(
      tenantId,
      workspaceId,
    );

    if (!override) {
      throw new BadRequestException(
        'Configure o e-mail da agência em Configurações > E-mail para enviar mensagens.',
      );
    }

    const [company, profile] = await Promise.all([
      this.getCompany(tenantId, workspaceId),
      message.includeWhatsapp
        ? this.profileRepo.findOne({
            where: { tenantId, userId: message.senderUserId },
          })
        : Promise.resolve(null),
    ]);
    const whatsappUrl = whatsappLink(resolveUserWhatsAppPhone(profile));
    const rendered = renderLeadEmail({
      subject: message.subject,
      bodyHtml,
      brand: {
        name:
          company.tradeName ||
          company.workspaceName ||
          company.legalName ||
          override.fromName ||
          '',
        logoUrl: publicAssetUrl(company.logoUrl),
        primaryColor: company.primaryColor,
        website: company.website,
        phone: company.phone,
      },
      whatsapp: whatsappUrl
        ? { url: whatsappUrl, label: 'Falar no WhatsApp' }
        : null,
    });

    try {
      await this.emailService.sendEmail({
        to: message.to,
        subject: message.subject,
        text: rendered.text,
        html: rendered.html,
        override,
      });
    } catch {
      throw new ServiceUnavailableException(
        'O servidor de e-mail da agência recusou o envio. Confira as configurações em Configurações > E-mail.',
      );
    }

    return { fromEmail: override.fromEmail };
  }

  private async getEmailTransportOverride(
    tenantId: string,
    workspaceId?: string,
  ): Promise<EmailTransportOverride | undefined> {
    const settings = await this.emailRepo.findOne({
      where: workspaceId ? { tenantId, workspaceId } : { tenantId },
      order: { updatedAt: 'DESC' },
    });

    if (
      !settings?.smtpHost ||
      !settings.smtpUser ||
      !settings.smtpPasswordEncrypted ||
      !settings.fromEmail
    ) {
      return undefined;
    }

    const smtpPassword = this.cryptoService.decrypt(
      settings.smtpPasswordEncrypted,
    );

    if (!smtpPassword) {
      return undefined;
    }

    return {
      smtpHost: settings.smtpHost,
      smtpPort: settings.smtpPort ?? 587,
      smtpSecure: settings.smtpSecure,
      smtpUser: settings.smtpUser,
      smtpPassword,
      fromName: settings.fromName,
      fromEmail: settings.fromEmail,
    };
  }

  private hashToken(value: string) {
    return createHash('sha256').update(value).digest('hex');
  }

  private async sendEmailTwoFactorCode(
    tenantId: string,
    userId: string,
    email: string,
  ) {
    const code = String(randomInt(100000, 999999));

    await this.emailTwoFactorRepo.save(
      this.emailTwoFactorRepo.create({
        tenantId,
        userId,
        codeHash: this.hashToken(code),
        purpose: 'setup',
        expiresAt: new Date(Date.now() + 5 * 60 * 1000),
      }),
    );

    const { html, text } = renderTransactionalEmail({
      title: 'Codigo de verificacao',
      intro: 'Use este codigo para ativar o 2FA por e-mail no Lyra Agency.',
      secondaryText: `<strong>Codigo:</strong> ${code}`,
      footerText:
        'Este codigo expira em 5 minutos. Se voce nao solicitou esta alteracao, ignore este e-mail.',
    });

    await this.emailService.sendEmail({
      to: email,
      subject: 'Codigo de verificacao do Lyra Agency',
      html,
      text,
      override: await this.getEmailTransportOverride(tenantId),
    });
  }

  private async verifyEmailTwoFactorCode(
    tenantId: string,
    userId: string,
    code: string,
  ) {
    const record = await this.emailTwoFactorRepo.findOne({
      where: {
        tenantId,
        userId,
        purpose: 'setup',
      },
      order: { createdAt: 'DESC' },
    });

    if (
      !record ||
      record.usedAt ||
      record.expiresAt.getTime() < Date.now() ||
      record.attempts >= 5
    ) {
      throw new BadRequestException('Invalid or expired two-factor code.');
    }

    if (record.codeHash !== this.hashToken(code.trim())) {
      record.attempts += 1;
      await this.emailTwoFactorRepo.save(record);
      throw new BadRequestException('Invalid or expired two-factor code.');
    }

    record.usedAt = new Date();
    await this.emailTwoFactorRepo.save(record);
  }

  private async getUserSecuritySettings(tenantId: string, userId: string) {
    const entity =
      (await this.userSecurityRepo.findOne({ where: { tenantId, userId } })) ??
      this.userSecurityRepo.create({
        tenantId,
        userId,
        currentEmail: '',
        passwordHash: null,
        passwordUpdatedAt: null,
        twoFactorEnabled: false,
        twoFactorMethod: 'authenticator',
        twoFactorSecretEncrypted: null,
        twoFactorPendingSecretEncrypted: null,
        loginAlertsEnabled: true,
        trustedDevicesEnabled: true,
      });

    return {
      tenantId: entity.tenantId,
      userId: entity.userId,
      currentEmail: entity.currentEmail,
      passwordUpdatedAt: entity.passwordUpdatedAt,
      twoFactorEnabled: entity.twoFactorEnabled,
      twoFactorMethod: entity.twoFactorMethod ?? 'authenticator',
      twoFactorPending: Boolean(entity.twoFactorPendingSecretEncrypted),
      loginAlertsEnabled: entity.loginAlertsEnabled,
      trustedDevicesEnabled: entity.trustedDevicesEnabled,
      createdAt: entity.createdAt,
      updatedAt: entity.updatedAt,
    };
  }

  private async getUserSessions(
    tenantId: string,
    userId: string,
    currentSessionId?: string,
  ) {
    const sessions = await this.userSessionsRepo.find({
      where: {
        tenantId,
        userId,
      },
      order: { updatedAt: 'DESC', createdAt: 'DESC' },
      take: 25,
    });

    return sessions.map((session) => ({
      id: session.id,
      title: session.title,
      browser: session.browser,
      userAgent: this.summarizeUserAgent(session.userAgent),
      ipAddress: session.ipAddress,
      deviceName: session.deviceName,
      location: session.location,
      lastSeen: session.lastSeen,
      status: session.status,
      isCurrent: currentSessionId
        ? session.id === currentSessionId
        : session.status === 'current',
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      expiresAt: session.expiresAt,
      revokedAt: session.revokedAt,
    }));
  }

  private async getTrustedDevices(tenantId: string, userId: string) {
    const devices = await this.trustedDevicesRepo.find({
      where: {
        tenantId,
        userId,
        surface: 'agency',
        revokedAt: IsNull(),
      },
      order: { lastUsedAt: 'DESC', trustedAt: 'DESC', createdAt: 'DESC' },
      take: 25,
    });

    return devices.map((device) => ({
      id: device.id,
      deviceName: device.deviceName,
      userAgent: this.summarizeUserAgent(device.userAgent),
      ipAddress: device.ipAddress,
      location: device.location,
      trustedAt: device.trustedAt,
      lastUsedAt: device.lastUsedAt,
      createdAt: device.createdAt,
      updatedAt: device.updatedAt,
    }));
  }

  private async getLoginHistory(tenantId: string, userId: string) {
    const events = await this.loginEventsRepo.find({
      where: { tenantId, userId },
      order: { createdAt: 'DESC' },
      take: 100,
    });

    return events.map((event) => ({
      id: event.id,
      eventType: event.eventType,
      deviceName: event.deviceName,
      userAgent: this.summarizeUserAgent(event.userAgent),
      ipAddress: event.ipAddress,
      location: event.location,
      createdAt: event.createdAt,
    }));
  }

  private summarizeUserAgent(userAgent?: string | null) {
    if (!userAgent) {
      return null;
    }

    return userAgent.replace(/\s+/g, ' ').slice(0, 180);
  }

  private async getWorkspaceNotificationSettings(
    tenantId: string,
    workspaceId: string,
  ) {
    return (
      (await this.workspaceNotificationsRepo.findOne({
        where: { tenantId, workspaceId },
      })) ??
      this.workspaceNotificationsRepo.create({
        tenantId,
        workspaceId,
        quietHours: this.getDefaultQuietHours(),
      })
    );
  }

  private async getUserNotificationPreferences(
    tenantId: string,
    userId: string,
  ) {
    return (
      (await this.userNotificationPreferencesRepo.findOne({
        where: { tenantId, userId },
      })) ??
      this.userNotificationPreferencesRepo.create({
        tenantId,
        userId,
        preferences: this.getDefaultNotificationPreferences(),
      })
    );
  }

  private getDefaultQuietHours() {
    return [
      { key: 'monday', label: 'Segunda', start: '19:00', end: '08:00' },
      { key: 'tuesday', label: 'Terca', start: '19:00', end: '08:00' },
      { key: 'wednesday', label: 'Quarta', start: '19:00', end: '08:00' },
      { key: 'thursday', label: 'Quinta', start: '19:00', end: '08:00' },
      { key: 'friday', label: 'Sexta', start: '18:00', end: '09:00' },
      { key: 'saturday', label: 'Sabado', start: '13:00', end: '10:00' },
      { key: 'sunday', label: 'Domingo', start: '00:00', end: '23:59' },
    ];
  }

  private getDefaultNotificationPreferences() {
    return [
      { key: 'messages', app: true, email: true, push: true },
      { key: 'finance', app: true, email: true, push: false },
      { key: 'tasks', app: true, email: false, push: true },
      { key: 'calendar', app: true, email: true, push: true },
      { key: 'clients', app: true, email: true, push: false },
      { key: 'security', app: true, email: true, push: true },
      { key: 'system', app: true, email: false, push: false },
      {
        key: 'leadflow.hot_lead.detected',
        app: true,
        email: false,
        push: false,
        whatsapp: false,
      },
    ];
  }

  private getDefaultSecurityEmailTemplates() {
    const productName = this.getAgencyProductName();

    return {
      domain: this.getAgencyEmailDomain(),
      productName,
      fromName: this.getAgencySmtpFromName(),
      templates: {
        passwordReset: 'Recuperacao de senha',
        passwordChanged: 'Senha alterada',
        twoFactorCode: 'Codigo de verificacao',
        newLoginAlert: 'Novo login detectado',
        workspaceInvitation: `Convite para o ${productName}`,
      },
    };
  }

  private getAgencyProductName() {
    return process.env.AGENCY_PRODUCT_NAME || 'Lyra Agency';
  }

  private getAgencySmtpFromName() {
    return process.env.AGENCY_SMTP_FROM_NAME || 'Lyra Agency';
  }

  private getAgencyEmailDomain() {
    return process.env.AGENCY_EMAIL_DOMAIN || 'lyrasuite.com';
  }
}
