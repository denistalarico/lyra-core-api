import { ClientAreaCompanySettingsEntity } from '../entities/client-area-settings.entity';
import {
  validateModuleLevels,
  legacyDefaultLevel,
} from '../client-area-access-validation';
import {
  CLIENT_AREA_ACCOUNT_ROLES,
  CLIENT_AREA_MODULE_KEYS,
  type ClientAreaContext,
  type ClientAreaModuleLevels,
  type ClientAreaAccountRole,
} from '../client-area.types';
import {
  BadRequestException,
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import { InjectDataSource } from '@nestjs/typeorm';
import { createHash, randomBytes, randomUUID } from 'crypto';
import type { Request } from 'express';
import { MoreThan, DataSource, type EntityManager, In, IsNull } from 'typeorm';
import { AgencyIdentityCredentialsService } from '../../agency/agency-identity-credentials.service';
import {
  AgencyUserSecuritySettingsEntity,
  AgencyUserSessionEntity,
} from '../../agency/entities/agency-auth.entities';
import {
  AgencyUserProfileEntity,
  AgencyWorkspaceUserEntity,
} from '../../agency/entities/agency-settings.entities';
import { AgencyClientCompanyContext } from '../../clients/entities/agency-client-company-context.entity';
import { ContactEntity } from '../../contacts/entities/contact.entity';
import { ContactMethodEntity } from '../../contacts/entities/contact-method.entity';
import { extractLoginContext } from '../../auth/utils/login-context.util';
import {
  assertClientAreaEnabled,
  isClientAreaEnabled,
} from '../client-area.config';
import { assertClientAreaPasswordPolicy } from '../client-area-password.policy';
import {
  CLIENT_AREA_ERROR_CODES,
  CLIENT_AREA_INVITATION_TWO_FACTOR_TOKEN_TYPE,
  isClientAreaRole,
  isUuid,
  normalizeClientAreaEmail,
  type ClientAreaInvitationTwoFactorTokenPayload,
  type ClientAreaRole,
} from '../client-area.types';
import { ClientAreaInvitationEntity } from '../entities/client-area-invitation.entity';
import { ClientAreaIdentityPreferencesEntity } from '../entities/client-area-identity-preferences.entity';
import {
  generateClientAreaTemporaryPassword,
  upsertClientAreaIdentityAccess,
} from '../client-area-identity-access';
import { ClientAreaIdentityContactEntity } from '../entities/client-area-identity-contact.entity';
import { ClientAreaMembershipEntity } from '../entities/client-area-membership.entity';
import { companyDisplayName } from './client-area-authorization.service';
import {
  ClientAreaAuthService,
  type ClientAreaAuthenticatedResponse,
} from './client-area-auth.service';
import {
  CLIENT_AREA_ROLE_LABELS,
  ClientAreaEmailService,
} from './client-area-email.service';
import {
  ClientAreaMemberAuditService,
  type ClientAreaCompanyTuple,
} from './client-area-member-audit.service';
import {
  ClientAreaMembershipService,
  clientAreaCodedError,
  isUniqueViolation,
} from './client-area-membership.service';
import { ClientAreaEligibilityService } from './client-area-eligibility.service';
import {
  ensureClientAreaInviteeContact,
  invitableContactIds,
  inviteeUnavailable,
  parseClientAreaInvitee,
} from './client-area-invitee-contact';

const AGENCY_CONNECTION = 'agency';

/** Invitation validity (CA0 §Q: same 7 days as the Suite precedent). */
export const CLIENT_AREA_INVITATION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 32 random bytes → 64 hex chars; only the sha256 is persisted. */
const INVITATION_TOKEN_BYTES = 32;
const TWO_FACTOR_TOKEN_TTL = '5m';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Authenticated Agency operator, from the verified Agency JWT. */
export type ClientAreaAgencyActor = {
  tenantId: string;
  workspaceId: string;
  userId: string;
};

/**
 * F4 (2026-11-24) — the Client Owner inviting directly from the Client Area
 * goes through the same flow; the verified membership context replaces the
 * Agency JWT and the company is forced by it.
 */
export type ClientAreaInvitationActor =
  | ClientAreaAgencyActor
  | ClientAreaContext;

function isClientActor(
  actor: ClientAreaInvitationActor,
): actor is ClientAreaContext {
  return 'surface' in actor && actor.surface === 'client_area';
}

function surfaceOf(actor: ClientAreaInvitationActor) {
  return isClientActor(actor) ? ('client_area' as const) : ('agency' as const);
}

export type AcceptClientAreaInvitationInput = {
  token: string;
  mode: 'signup' | 'login';
  password?: string;
  passwordConfirmation?: string;
  displayName?: string;
  twoFactorToken?: string;
  code?: string;
};

export type ClientAreaInvitationAcceptTwoFactorChallenge = {
  requiresTwoFactor: true;
  method: 'email' | 'authenticator';
  twoFactorToken: string;
};

export type ClientAreaInvitationAcceptedResponse =
  ClientAreaAuthenticatedResponse & { accepted: true };

type CompanyRef = {
  company: AgencyClientCompanyContext;
  displayName: string;
};

type InvitationCompanyRef = CompanyRef & {
  inviterSurface: 'agency' | 'client_area';
};

function invitationInvalid() {
  // One answer for unknown, revoked, accepted, expired and "the company,
  // client or inviter is no longer valid": a token is not enumerable.
  return new NotFoundException({
    statusCode: 404,
    error: 'Not Found',
    message: 'This invitation is invalid or has expired.',
    code: CLIENT_AREA_ERROR_CODES.invitationInvalid,
  });
}

function invitationNotFound() {
  return clientAreaCodedError(
    NotFoundException,
    404,
    CLIENT_AREA_ERROR_CODES.invitationNotFound,
    'Invitation not found.',
  );
}

function companyUnavailable() {
  return clientAreaCodedError(
    NotFoundException,
    404,
    CLIENT_AREA_ERROR_CODES.companyUnavailable,
    'Company is not available.',
  );
}

function ambiguous() {
  return clientAreaCodedError(
    ConflictException,
    409,
    CLIENT_AREA_ERROR_CODES.accountAmbiguous,
    'This email is linked to more than one account in the agency. Contact your agency.',
  );
}

function agencyOperator() {
  return clientAreaCodedError(
    ConflictException,
    409,
    CLIENT_AREA_ERROR_CODES.identityIsAgencyOperator,
    'This email belongs to an Agency user and cannot join the Client Area.',
  );
}

function hasCode(error: unknown, code: string) {
  return (
    error instanceof HttpException &&
    (error.getResponse() as { code?: unknown })?.code === code
  );
}

/**
 * CA2 — Client Area invitations (CA0 §P/§Q) and the Agency side of member
 * management.
 *
 * - Only an authorized Agency operator creates, resends or revokes an
 *   invitation, always through a Company Context of an Agency Client of the
 *   operator's own workspace. Tenant/workspace/client come from the Company
 *   Context row, never from the request.
 * - The plaintext token exists only in the email; the row stores sha256.
 * - An invitation authorizes nothing by itself: no login, directory entry or
 *   company context. Only the membership created at acceptance does.
 * - Acceptance: the token finds the row; company, role and email come from
 *   the row. An existing identity must authenticate (password + 2FA when
 *   enabled); a new one is created with the invitation email. Invitation,
 *   identity and membership commit in one transaction.
 */
@Injectable()
export class ClientAreaInvitationService {
  private readonly logger = new Logger(ClientAreaInvitationService.name);

  constructor(
    @InjectDataSource(AGENCY_CONNECTION)
    private readonly dataSource: DataSource,
    private readonly memberships: ClientAreaMembershipService,
    private readonly audit: ClientAreaMemberAuditService,
    private readonly emails: ClientAreaEmailService,
    private readonly credentials: AgencyIdentityCredentialsService,
    private readonly auth: ClientAreaAuthService,
    private readonly jwtService: JwtService,
    private readonly config: ConfigService,
    private readonly eligibility: ClientAreaEligibilityService,
  ) {}

  // ─── Agency side ──────────────────────────────────────────────────────────

  async listForCompany(
    actor: ClientAreaAgencyActor,
    clientId: string,
    companyContextId: string,
  ) {
    const manager = this.dataSource.manager;
    const { company, displayName } = await this.resolveAgencyCompany(
      manager,
      actor,
      clientId,
      companyContextId,
    );
    await this.memberships.assertAgencyActor(
      manager,
      actor.tenantId,
      company.workspaceId,
      actor.userId,
    );

    const [memberships, invitations] = await Promise.all([
      manager.getRepository(ClientAreaMembershipEntity).find({
        where: { tenantId: company.tenantId, companyContextId: company.id },
        order: { grantedAt: 'DESC' },
      }),
      manager.getRepository(ClientAreaInvitationEntity).find({
        where: {
          tenantId: company.tenantId,
          companyContextId: company.id,
          status: 'pending',
        },
        order: { createdAt: 'DESC' },
      }),
    ]);

    const userIds = [...new Set(memberships.map((entry) => entry.userId))];
    const [identities, profiles, identityContacts, accessStates] =
      userIds.length
        ? await Promise.all([
            manager.getRepository(AgencyUserSecuritySettingsEntity).find({
              where: { tenantId: company.tenantId, userId: In(userIds) },
            }),
            manager.getRepository(AgencyUserProfileEntity).find({
              where: { tenantId: company.tenantId, userId: In(userIds) },
            }),
            manager.getRepository(ClientAreaIdentityContactEntity).find({
              where: {
                tenantId: company.tenantId,
                userId: In(userIds),
                status: 'active',
              },
            }),
            manager.getRepository(ClientAreaIdentityPreferencesEntity).find({
              where: { tenantId: company.tenantId, userId: In(userIds) },
            }),
          ])
        : [[], [], [], []];
    const accessOf = new Map(accessStates.map((row) => [row.userId, row]));
    const contactIds = [
      ...new Set(identityContacts.map((link) => link.contactId)),
    ];
    const contacts = contactIds.length
      ? await manager.getRepository(ContactEntity).find({
          where: {
            tenantId: company.tenantId,
            workspaceId: company.workspaceId,
            id: In(contactIds),
          },
        })
      : [];
    const emailOf = new Map(identities.map((i) => [i.userId, i.currentEmail]));
    const nameOf = new Map(profiles.map((p) => [p.userId, p.displayName]));
    const identityContactOf = new Map(
      identityContacts.map((link) => [link.userId, link.contactId]),
    );
    const contactNameOf = new Map(
      contacts.map((contact) => [contact.id, contact.displayName]),
    );
    const now = Date.now();

    return {
      company: {
        companyContextId: company.id,
        displayName,
        status: company.status,
      },
      clientAreaEnabled: isClientAreaEnabled(this.config),
      members: memberships
        .sort(
          (left, right) =>
            Number(right.status === 'active') -
            Number(left.status === 'active'),
        )
        .map((membership) => {
          const email = emailOf.get(membership.userId) ?? null;
          const contactId = identityContactOf.get(membership.userId) ?? null;
          return {
            membershipId: membership.id,
            userId: membership.userId,
            email,
            displayName: nameOf.get(membership.userId)?.trim() || email,
            contactId,
            contactDisplayName: contactId
              ? (contactNameOf.get(contactId) ?? null)
              : null,
            companies: [{ companyContextId: company.id, displayName }],
            role: membership.role,
            accountRole: membership.role,
            status: membership.status,
            grantedAt: membership.grantedAt,
            revokedAt: membership.revokedAt,
            // 2026-12-01 — present only for a login the agency prepared.
            provisionedAccess: accessOf.get(membership.userId)?.provisionedAt
              ? {
                  provisionedAt: accessOf.get(membership.userId)!.provisionedAt,
                  credentialsSentAt: accessOf.get(membership.userId)!
                    .credentialsSentAt,
                  passwordChangeRequired: accessOf.get(membership.userId)!
                    .passwordChangeRequired,
                }
              : null,
          };
        }),
      invitations: invitations.map((invitation) => ({
        invitationId: invitation.id,
        email: invitation.email,
        role: invitation.role,
        expiresAt: invitation.expiresAt,
        expired: invitation.expiresAt.getTime() <= now,
        createdAt: invitation.createdAt,
        contactId: invitation.contactId,
      })),
    };
  }

  /**
   * F4 (2026-11-24) — pending invitations of the Client Owner's own company,
   * whoever sent them (Agency or Owner). Owner invitations stay with the
   * Agency and are not listed.
   */
  async listPendingForClient(actor: ClientAreaContext) {
    const manager = this.dataSource.manager;
    const { company } = await this.resolveAgencyCompany(
      manager,
      actor,
      actor.agencyClientId,
      actor.companyContextId,
    );
    await this.assertInviter(manager, actor, company);
    const rows = await manager.getRepository(ClientAreaInvitationEntity).find({
      where: {
        tenantId: company.tenantId,
        companyContextId: company.id,
        status: 'pending',
        role: 'client_member',
      },
      order: { createdAt: 'DESC' },
    });
    const now = Date.now();
    return {
      invitations: rows.map((invitation) => ({
        ...this.projectInvitation(invitation),
        moduleLevels: invitation.moduleLevels ?? {},
        expired: invitation.expiresAt.getTime() <= now,
      })),
    };
  }

  /** Agency-only, company-scoped projection for the person-first CA4 invite UI. */
  async listEligibleContacts(
    actor: ClientAreaAgencyActor,
    clientId: string,
    companyContextId: string,
  ) {
    const manager = this.dataSource.manager;
    const { company } = await this.resolveAgencyCompany(
      manager,
      actor,
      clientId,
      companyContextId,
      { requireUsable: true },
    );
    await this.memberships.assertAgencyActor(
      manager,
      actor.tenantId,
      company.workspaceId,
      actor.userId,
    );
    const rows = await manager
      .getRepository(ContactEntity)
      .createQueryBuilder('person')
      .innerJoin(
        'contact_company_links',
        'link',
        `link.person_contact_id = person.id AND link.tenant_id = person.tenant_id
          AND link.workspace_id = person.workspace_id AND link.status = 'active'`,
      )
      .where('person.tenant_id = :tenantId', { tenantId: company.tenantId })
      .andWhere('person.workspace_id = :workspaceId', {
        workspaceId: company.workspaceId,
      })
      .andWhere('link.company_contact_id = :companyContactId', {
        companyContactId: company.companyContactId,
      })
      .andWhere(`person.type = 'person' AND person.status = 'active'`)
      .orderBy('person.display_name', 'ASC')
      .getMany();
    const methods = rows.length
      ? await manager.getRepository(ContactMethodEntity).find({
          where: {
            tenantId: company.tenantId,
            workspaceId: company.workspaceId,
            type: 'email',
            contactId: In(rows.map((row) => row.id)),
          },
          order: { isPrimary: 'DESC', createdAt: 'ASC' },
        })
      : [];
    const usable = new Map(
      rows.map((contact) => [
        contact.id,
        methods
          .filter((method) => method.contactId === contact.id)
          .find((method) => EMAIL_PATTERN.test(method.value.trim())),
      ]),
    );
    const usableEmails = [
      ...new Set(
        [...usable.values()]
          .filter((method): method is ContactMethodEntity => Boolean(method))
          .map((method) => normalizeClientAreaEmail(method.value)),
      ),
    ];
    // Lets the UI reuse the existing login (no new password) for a person
    // who already has a Client Area account, e.g. in another company.
    const withAccount = new Set(
      usableEmails.length
        ? (
            await manager
              .getRepository(AgencyUserSecuritySettingsEntity)
              .createQueryBuilder('identity')
              .where('identity.tenant_id = :tenantId', {
                tenantId: company.tenantId,
              })
              .andWhere(
                'LOWER(BTRIM(identity.current_email)) IN (:...emails)',
                {
                  emails: usableEmails,
                },
              )
              .getMany()
          ).map((identity) => normalizeClientAreaEmail(identity.currentEmail))
        : [],
    );
    return rows.map((contact) => {
      const own = methods.filter((method) => method.contactId === contact.id);
      const email = usable.get(contact.id);
      // Lets the UI say "e-mail inválido" (fix it in Contatos) instead of
      // "sem e-mail" when the person has an address that can't receive mail.
      const invalidEmail = email ? null : (own[0]?.value.trim() ?? null);
      return {
        contactId: contact.id,
        contactDisplayName: contact.displayName,
        email: email?.value.trim() ?? null,
        invalidEmail: invalidEmail || null,
        hasAccount: email
          ? withAccount.has(normalizeClientAreaEmail(email.value))
          : false,
      };
    });
  }

  async invite(
    actor: ClientAreaInvitationActor,
    clientId: string,
    companyContextId: string,
    input: {
      contactId?: unknown;
      email?: unknown;
      role?: unknown;
      accountRole?: unknown;
      moduleLevels?: ClientAreaModuleLevels;
      /** F3 — only the Client Owner's invitation reads these. */
      firstName?: unknown;
      lastName?: unknown;
      jobTitle?: unknown;
    },
  ) {
    // Fail closed: an invitation emails a link to the Client Area, which is
    // useless (404) while the surface is off.
    assertClientAreaEnabled(this.config);

    if (
      (input.role !== undefined && !isClientAreaRole(input.role)) ||
      (input.accountRole !== undefined &&
        !(CLIENT_AREA_ACCOUNT_ROLES as readonly unknown[]).includes(
          input.accountRole,
        )) ||
      // F4: the Client Owner invites Members only; ownership moves by
      // transfer, and legacy role names are Agency compatibility input.
      (isClientActor(actor) &&
        (input.role !== undefined ||
          (input.accountRole ?? 'client_member') !== 'client_member'))
    ) {
      throw clientAreaCodedError(
        BadRequestException,
        400,
        CLIENT_AREA_ERROR_CODES.roleInvalid,
        'Invalid Client Area role.',
      );
    }
    const role = input.accountRole ?? input.role ?? 'client_member';
    if (input.moduleLevels !== undefined)
      validateModuleLevels(input.moduleLevels);
    const invitee = isClientActor(actor) ? parseClientAreaInvitee(input) : null;
    const token = randomBytes(INVITATION_TOKEN_BYTES).toString('hex');

    const created = await this.runInvitationTransaction(async (manager) => {
      await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `client_area_access:${companyContextId}`,
      ]);
      const ref = await this.resolveAgencyCompany(
        manager,
        actor,
        clientId,
        companyContextId,
        { requireUsable: true },
      );
      await this.assertInviter(manager, actor, ref.company);
      const { effectiveRole, moduleLevels } = await this.planGrant(
        manager,
        actor,
        ref.company,
        role,
        input,
      );
      let contact: {
        contactId: string;
        email: string;
        emailNormalized: string;
      };
      let existingAccount: boolean;
      if (invitee) {
        // F3 (D12): the Owner needs no CRM person beforehand. A refusal
        // below rolls back whatever was created here.
        const probe = {
          tenantId: ref.company.tenantId,
          emailNormalized: invitee.emailNormalized,
        };
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `client_area_identity:${probe.tenantId}:${probe.emailNormalized}`,
        ]);
        existingAccount = await this.assertInvitableFor(
          actor,
          manager,
          ref.company,
          invitee.emailNormalized,
        );
        const [identity] = await this.findIdentitiesByEmail(manager, probe);
        contact = {
          contactId: await ensureClientAreaInviteeContact(
            manager,
            ref.company,
            invitee,
            actor.userId,
            identity?.userId ?? null,
          ),
          email: invitee.email,
          emailNormalized: invitee.emailNormalized,
        };
      } else {
        contact = await this.resolveInvitationContact(
          manager,
          ref.company,
          input,
        );
        existingAccount = await this.assertInvitable(
          manager,
          ref.company,
          contact.emailNormalized,
        );
        await this.assertContactInvitable(
          actor,
          manager,
          ref.company,
          contact.contactId,
          contact.emailNormalized,
        );
      }

      const invitations = manager.getRepository(ClientAreaInvitationEntity);
      const pending = await invitations.findOne({
        where: {
          companyContextId: ref.company.id,
          emailNormalized: contact.emailNormalized,
          status: 'pending',
        },
        lock: { mode: 'pessimistic_write' },
      });

      if (pending && pending.expiresAt.getTime() > Date.now()) {
        throw clientAreaCodedError(
          ConflictException,
          409,
          CLIENT_AREA_ERROR_CODES.invitationPending,
          'There is already a pending invitation for this email. Resend it instead.',
        );
      }

      if (pending) {
        // An expired pending invitation is history, not a conflict.
        await invitations.update(
          { id: pending.id, status: 'pending' },
          {
            status: 'revoked',
            revokedAt: new Date(),
            revokedByUserId: actor.userId,
          },
        );
        await this.audit.record(manager, {
          company: tupleOf(ref.company),
          action: 'invitation_revoked',
          actorSurface: surfaceOf(actor),
          actorUserId: actor.userId,
          invitationId: pending.id,
          targetEmail: pending.email,
          metadata: { reason: 'expired_replaced' },
        });
      }

      const invitation = await this.insertInvitation(manager, {
        company: tupleOf(ref.company),
        contactId: contact.contactId,
        email: contact.email,
        emailNormalized: contact.emailNormalized,
        role: effectiveRole,
        moduleLevels,
        token,
        invitedByUserId: actor.userId,
      });
      await this.audit.record(manager, {
        company: tupleOf(ref.company),
        action: 'invited',
        actorSurface: surfaceOf(actor),
        actorUserId: actor.userId,
        invitationId: invitation.id,
        targetEmail: invitation.email,
        newRole: effectiveRole,
        metadata: { existingAccount },
      });

      return { invitation, ref, existingAccount };
    });

    const delivery = await this.deliver(created.invitation, token, created.ref);

    return {
      invitation: this.projectInvitation(created.invitation),
      // D12: the Owner never learns whether the email was already known.
      ...(isClientActor(actor)
        ? {}
        : { existingAccount: created.existingAccount }),
      delivery,
    };
  }

  /**
   * CA7 (D-12) — role and module levels of a new access, shared by invitation
   * and provisioning: the first access of a company reserves ownership, one
   * Owner per company, and levels only for modules the agency switched on.
   * The caller holds the company's advisory lock.
   */
  private async planGrant(
    manager: EntityManager,
    actor: ClientAreaInvitationActor,
    company: AgencyClientCompanyContext,
    role: unknown,
    input: {
      role?: unknown;
      accountRole?: unknown;
      moduleLevels?: ClientAreaModuleLevels;
    },
  ): Promise<{
    effectiveRole: ClientAreaAccountRole;
    moduleLevels: ClientAreaModuleLevels;
  }> {
    const hasMember = await manager
      .getRepository(ClientAreaMembershipEntity)
      .exists({
        where: { companyContextId: company.id, status: 'active' },
      });
    const hasInvitation = await manager
      .getRepository(ClientAreaInvitationEntity)
      .exists({
        where: {
          companyContextId: company.id,
          status: 'pending',
          expiresAt: MoreThan(new Date()),
        },
      });
    const effectiveRole: ClientAreaAccountRole =
      !isClientActor(actor) &&
      ((!hasMember && !hasInvitation) || role === 'client_owner')
        ? 'client_owner'
        : 'client_member';
    if (
      effectiveRole === 'client_owner' &&
      ((await manager.getRepository(ClientAreaMembershipEntity).exists({
        where: {
          companyContextId: company.id,
          status: 'active',
          role: 'client_owner',
        },
      })) ||
        (await manager.getRepository(ClientAreaInvitationEntity).exists({
          where: {
            companyContextId: company.id,
            status: 'pending',
            role: 'client_owner',
            expiresAt: MoreThan(new Date()),
          },
        })))
    )
      throw new ConflictException(
        'The company already has an Owner or a pending Owner invitation.',
      );
    const settings = await manager
      .getRepository(ClientAreaCompanySettingsEntity)
      .findOne({
        where: { companyContextId: company.id, tenantId: actor.tenantId },
      });
    const defaults: ClientAreaModuleLevels = {};
    for (const key of CLIENT_AREA_MODULE_KEYS) {
      const setting = settings?.moduleSettings?.[key];
      if (setting?.enabled && key !== 'agency_billing' && setting.defaultLevel)
        defaults[key] =
          input.role && isClientAreaRole(input.role) && !input.accountRole
            ? legacyDefaultLevel(input.role)
            : setting.defaultLevel;
    }
    const moduleLevels = input.moduleLevels ?? defaults;
    for (const key of Object.keys(
      moduleLevels,
    ) as (keyof ClientAreaModuleLevels)[])
      if (key === 'agency_billing' || !settings?.moduleSettings?.[key]?.enabled)
        throw clientAreaCodedError(
          BadRequestException,
          400,
          CLIENT_AREA_ERROR_CODES.moduleUnavailable,
          'Invitation cannot grant a disabled or Owner-only module.',
        );
    return { effectiveRole, moduleLevels };
  }

  /**
   * 2026-12-01 — the agency creates the login itself, with an initial
   * password it chooses, so it can prepare the environment (and validate the
   * client's UI) before handing the access over. Same eligibility as an
   * invitation (CRM person of the company, not an Agency operator, one Owner
   * per company), but the identity and the membership exist at once.
   *
   * A person who already has a Client Area account in this agency (e.g. the
   * same client with a second company) keeps ONE login: the new company is
   * added to the existing identity and the password is neither asked nor
   * touched — the agency must never replace a password the person owns.
   *
   * Nothing is emailed here; `sendCredentials` does it when the agency is done.
   */
  async provision(
    actor: ClientAreaAgencyActor,
    clientId: string,
    companyContextId: string,
    input: {
      contactId?: unknown;
      accountRole?: unknown;
      moduleLevels?: ClientAreaModuleLevels;
      password?: unknown;
      passwordConfirmation?: unknown;
    },
  ) {
    assertClientAreaEnabled(this.config);
    if (
      input.accountRole !== undefined &&
      !(CLIENT_AREA_ACCOUNT_ROLES as readonly unknown[]).includes(
        input.accountRole,
      )
    ) {
      throw clientAreaCodedError(
        BadRequestException,
        400,
        CLIENT_AREA_ERROR_CODES.roleInvalid,
        'Invalid Client Area role.',
      );
    }
    const role = input.accountRole ?? 'client_member';
    if (input.moduleLevels !== undefined)
      validateModuleLevels(input.moduleLevels);

    // Phase 1 — outside the lock: argon2 is slow. The policy needs the email
    // (password ≠ email), so the person is resolved once here and re-checked
    // inside the transaction.
    const outside = this.dataSource.manager;
    const preview = await this.resolveAgencyCompany(
      outside,
      actor,
      clientId,
      companyContextId,
      { requireUsable: true },
    );
    const previewContact = await this.resolveInvitationContact(
      outside,
      preview.company,
      { contactId: input.contactId },
    );
    // A new identity needs the initial password; an existing one keeps its own.
    const hasIdentity =
      (
        await this.findIdentitiesByEmail(outside, {
          tenantId: preview.company.tenantId,
          emailNormalized: previewContact.emailNormalized,
        })
      ).length > 0;
    const passwordHash = hasIdentity
      ? null
      : await this.credentials.hashPassword(
          assertClientAreaPasswordPolicy({
            password: input.password,
            confirmation: input.passwordConfirmation ?? input.password,
            email: previewContact.emailNormalized,
          }),
        );

    try {
      return await this.dataSource.transaction(async (manager) => {
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `client_area_access:${companyContextId}`,
        ]);
        const ref = await this.resolveAgencyCompany(
          manager,
          actor,
          clientId,
          companyContextId,
          { requireUsable: true },
        );
        await this.assertInviter(manager, actor, ref.company);
        const contact = await this.resolveInvitationContact(
          manager,
          ref.company,
          { contactId: input.contactId },
        );
        if (contact.emailNormalized !== previewContact.emailNormalized) {
          throw new ConflictException('The person changed meanwhile. Retry.');
        }
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `client_area_identity:${ref.company.tenantId}:${contact.emailNormalized}`,
        ]);
        const existingAccount = await this.assertInvitable(
          manager,
          ref.company,
          contact.emailNormalized,
        );
        if (!existingAccount && !passwordHash) {
          // The account vanished between the two phases: ask for a password.
          throw clientAreaCodedError(
            BadRequestException,
            400,
            CLIENT_AREA_ERROR_CODES.passwordPolicy,
            'An initial password is required for a new account.',
          );
        }

        // A pending invitation of the same person is superseded by the
        // access itself (and must not keep reserving the Owner seat).
        const invitations = manager.getRepository(ClientAreaInvitationEntity);
        const pending = await invitations.find({
          where: {
            companyContextId: ref.company.id,
            emailNormalized: contact.emailNormalized,
            status: 'pending',
          },
          lock: { mode: 'pessimistic_write' },
        });
        for (const invitation of pending) {
          await invitations.update(
            { id: invitation.id, status: 'pending' },
            {
              status: 'revoked',
              revokedAt: new Date(),
              revokedByUserId: actor.userId,
            },
          );
          await this.audit.record(manager, {
            company: tupleOf(ref.company),
            action: 'invitation_revoked',
            actorSurface: 'agency',
            actorUserId: actor.userId,
            invitationId: invitation.id,
            targetEmail: invitation.email,
            metadata: { reason: 'replaced_by_provisioned_access' },
          });
        }

        const { effectiveRole, moduleLevels } = await this.planGrant(
          manager,
          actor,
          ref.company,
          role,
          { accountRole: input.accountRole, moduleLevels: input.moduleLevels },
        );
        const person = await manager.getRepository(ContactEntity).findOne({
          where: {
            id: contact.contactId,
            tenantId: ref.company.tenantId,
            workspaceId: ref.company.workspaceId,
          },
        });
        const displayName =
          person?.displayName?.trim().slice(0, 120) || contact.email;
        // `assertInvitable` already refused an ambiguous email, an Agency
        // operator and an existing membership of this company.
        const userId = existingAccount
          ? (
              await this.findIdentitiesByEmail(manager, {
                tenantId: ref.company.tenantId,
                emailNormalized: contact.emailNormalized,
              })
            )[0].userId
          : await this.createIdentity(
              manager,
              {
                tenantId: ref.company.tenantId,
                emailNormalized: contact.emailNormalized,
              },
              { passwordHash: passwordHash!, displayName },
            );
        await this.eligibility.linkIdentityInTransaction(manager, {
          tenantId: ref.company.tenantId,
          workspaceId: ref.company.workspaceId,
          userId,
          contactId: contact.contactId,
          linkedByUserId: actor.userId,
        });
        const membership = await this.memberships.grantInTransaction(manager, {
          tenantId: ref.company.tenantId,
          companyContextId: ref.company.id,
          userId,
          role: effectiveRole,
          moduleLevels,
          grantedByUserId: actor.userId,
          grantorSurface: 'agency',
        });
        // The access state is the identity's: an existing login keeps it
        // (still pending delivery, already sent, or never provisioned).
        if (!existingAccount)
          await upsertClientAreaIdentityAccess(
            manager,
            { tenantId: ref.company.tenantId, userId },
            {
              provisionedAt: new Date(),
              provisionedByUserId: actor.userId,
              credentialsSentAt: null,
              passwordChangeRequired: false,
            },
          );
        await this.audit.record(manager, {
          company: tupleOf(ref.company),
          action: 'access_provisioned',
          actorSurface: 'agency',
          actorUserId: actor.userId,
          membershipId: membership.id,
          targetUserId: userId,
          targetEmail: contact.email,
          newRole: effectiveRole,
          metadata: { existingAccount },
        });

        return {
          member: {
            membershipId: membership.id,
            userId,
            email: contact.email,
            displayName,
            accountRole: effectiveRole,
          },
          existingAccount,
          loginUrl: await this.emails.loginUrl(
            ref.company.tenantId,
            ref.company.workspaceId,
          ),
        };
      });
    } catch (error) {
      if (isUniqueViolation(error)) throw this.memberships.membershipExists();
      throw error;
    }
  }

  /**
   * 2026-12-01 — hands a prepared access over: a NEW temporary password
   * (the agency's initial one is never mailed, and only its hash exists),
   * every Client Area session of the identity ends (the agency's included),
   * and the person must replace the password on the first login.
   *
   * Allowed while the agency still holds the credentials: a provisioned
   * identity whose owner has not chosen a password yet. After that, the
   * person recovers access with "Esqueci minha senha", never by the agency
   * resetting it.
   */
  async sendCredentials(
    actor: ClientAreaAgencyActor,
    clientId: string,
    companyContextId: string,
    membershipId: string,
  ) {
    assertClientAreaEnabled(this.config);
    if (!isUuid(membershipId)) throw this.memberships.membershipNotFound();
    const temporaryPassword = generateClientAreaTemporaryPassword();
    const passwordHash = await this.credentials.hashPassword(temporaryPassword);

    const prepared = await this.dataSource.transaction(async (manager) => {
      const ref = await this.resolveAgencyCompany(
        manager,
        actor,
        clientId,
        companyContextId,
        { requireUsable: true },
      );
      await this.assertInviter(manager, actor, ref.company);
      const membership = await manager
        .getRepository(ClientAreaMembershipEntity)
        .findOne({
          where: {
            id: membershipId,
            tenantId: ref.company.tenantId,
            companyContextId: ref.company.id,
            status: 'active',
          },
        });
      if (!membership) throw this.memberships.membershipNotFound();
      const scope = {
        tenantId: membership.tenantId,
        userId: membership.userId,
      };
      const identity = await manager
        .getRepository(AgencyUserSecuritySettingsEntity)
        .findOne({ where: scope, lock: { mode: 'pessimistic_write' } });
      const state = await manager
        .getRepository(ClientAreaIdentityPreferencesEntity)
        .findOne({ where: scope });
      if (
        !identity ||
        !state?.provisionedAt ||
        (state.credentialsSentAt && !state.passwordChangeRequired)
      ) {
        throw clientAreaCodedError(
          ConflictException,
          409,
          CLIENT_AREA_ERROR_CODES.credentialsUnavailable,
          'This person already chose a password. Use the password recovery instead.',
        );
      }
      const now = new Date();
      await manager
        .getRepository(AgencyUserSecuritySettingsEntity)
        .update(scope, { passwordHash, passwordUpdatedAt: now });
      await manager.getRepository(AgencyUserSessionEntity).update(
        {
          ...scope,
          surface: 'client_area',
          revokedAt: IsNull(),
        },
        { status: 'expired', revokedAt: now },
      );
      await upsertClientAreaIdentityAccess(manager, scope, {
        credentialsSentAt: now,
        passwordChangeRequired: true,
      });
      await this.audit.record(manager, {
        company: tupleOf(ref.company),
        action: 'credentials_sent',
        actorSurface: 'agency',
        actorUserId: actor.userId,
        membershipId: membership.id,
        targetUserId: membership.userId,
        targetEmail: identity.currentEmail,
        metadata: { resend: Boolean(state.credentialsSentAt) },
      });
      return {
        company: ref.company,
        displayName: ref.displayName,
        email: identity.currentEmail,
        sentAt: now,
      };
    });

    let delivery: 'sent' | 'failed' = 'sent';
    try {
      await this.emails.sendAccessCredentials({
        tenantId: prepared.company.tenantId,
        workspaceId: prepared.company.workspaceId,
        to: prepared.email,
        companyDisplayName: prepared.displayName,
        temporaryPassword,
      });
    } catch (error) {
      // The new password is committed; "Reenviar acesso" issues another one.
      this.logger.warn(
        `Client Area credentials email for membership ${membershipId} failed: ${(error as Error)?.message}`,
      );
      delivery = 'failed';
    }

    return {
      email: prepared.email,
      credentialsSentAt: prepared.sentAt,
      delivery,
    };
  }

  /**
   * New token, new expiry, old token dead: the pending row is revoked and
   * points at a fresh row (`superseded_by_invitation_id`), so every token
   * ever sent stays traceable and no token is ever reused.
   */
  async resend(
    actor: ClientAreaInvitationActor,
    clientId: string,
    companyContextId: string,
    invitationId: string,
  ) {
    assertClientAreaEnabled(this.config);

    if (!isUuid(invitationId)) {
      throw invitationNotFound();
    }
    const token = randomBytes(INVITATION_TOKEN_BYTES).toString('hex');

    const created = await this.runInvitationTransaction(async (manager) => {
      const ref = await this.resolveAgencyCompany(
        manager,
        actor,
        clientId,
        companyContextId,
        { requireUsable: true },
      );
      await this.assertInviter(manager, actor, ref.company);

      const invitations = manager.getRepository(ClientAreaInvitationEntity);
      const previous = await invitations.findOne({
        where: {
          id: invitationId,
          tenantId: ref.company.tenantId,
          companyContextId: ref.company.id,
          status: 'pending',
        },
        lock: { mode: 'pessimistic_write' },
      });

      if (!previous) {
        throw invitationNotFound();
      }
      // F4: an Owner invitation stays with the Agency (ownership transfer).
      if (isClientActor(actor) && previous.role === 'client_owner') {
        throw invitationNotFound();
      }

      const existingAccount = await this.assertInvitableFor(
        actor,
        manager,
        ref.company,
        previous.emailNormalized,
      );

      const contactId = await this.assertStoredInvitationContact(
        manager,
        ref.company,
        previous,
      );
      // An expired invitation may have been overtaken by one to another email.
      await this.assertContactInvitable(
        actor,
        manager,
        ref.company,
        contactId,
        previous.emailNormalized,
      );
      await invitations.update(
        { id: previous.id, status: 'pending' },
        {
          status: 'revoked',
          revokedAt: new Date(),
          revokedByUserId: actor.userId,
        },
      );
      const invitation = await this.insertInvitation(manager, {
        company: tupleOf(ref.company),
        contactId,
        email: previous.email,
        emailNormalized: previous.emailNormalized,
        role: previous.role,
        moduleLevels: previous.moduleLevels,
        token,
        invitedByUserId: actor.userId,
      });
      await invitations.update(
        { id: previous.id },
        { supersededByInvitationId: invitation.id },
      );
      await this.audit.record(manager, {
        company: tupleOf(ref.company),
        action: 'invitation_resent',
        actorSurface: surfaceOf(actor),
        actorUserId: actor.userId,
        invitationId: invitation.id,
        targetEmail: invitation.email,
        newRole: invitation.role,
        metadata: { previousInvitationId: previous.id },
      });

      return { invitation, ref, existingAccount };
    });

    const delivery = await this.deliver(created.invitation, token, created.ref);

    return {
      invitation: this.projectInvitation(created.invitation),
      // D12: the Owner never learns whether the email was already known.
      ...(isClientActor(actor)
        ? {}
        : { existingAccount: created.existingAccount }),
      delivery,
    };
  }

  /** Revokes a pending invitation. Never deletes; its token stops working. */
  /** CA5: same transition/audit as a single invitation revoke, in the
   * company's removal transaction. Pending rows are historical, never deleted. */
  async revokePendingForCompanyInTransaction(
    manager: EntityManager,
    company: ClientAreaCompanyTuple,
    actorUserId: string | null,
    reason: string,
  ): Promise<number> {
    const repo = manager.getRepository(ClientAreaInvitationEntity);
    const pending = await repo.find({
      where: { ...company, status: 'pending' },
      lock: { mode: 'pessimistic_write' },
    });
    for (const invitation of pending) {
      await repo.update(
        { id: invitation.id, status: 'pending' },
        {
          status: 'revoked',
          revokedAt: new Date(),
          revokedByUserId: actorUserId,
        },
      );
      await this.audit.record(manager, {
        company,
        action: 'invitation_revoked',
        actorSurface: actorUserId ? 'agency' : 'system',
        actorUserId,
        invitationId: invitation.id,
        targetEmail: invitation.email,
        metadata: { reason },
      });
    }
    return pending.length;
  }

  async revokeInvitation(
    actor: ClientAreaInvitationActor,
    clientId: string,
    companyContextId: string,
    invitationId: string,
  ) {
    if (!isUuid(invitationId)) {
      throw invitationNotFound();
    }

    return this.dataSource.transaction(async (manager) => {
      const { company } = await this.resolveAgencyCompany(
        manager,
        actor,
        clientId,
        companyContextId,
      );
      await this.assertInviter(manager, actor, company);

      const invitations = manager.getRepository(ClientAreaInvitationEntity);
      const invitation = await invitations.findOne({
        where: {
          id: invitationId,
          tenantId: company.tenantId,
          companyContextId: company.id,
          status: 'pending',
        },
        lock: { mode: 'pessimistic_write' },
      });

      if (
        !invitation ||
        (isClientActor(actor) && invitation.role === 'client_owner')
      ) {
        throw invitationNotFound();
      }

      const revokedAt = new Date();
      await invitations.update(
        { id: invitation.id, status: 'pending' },
        { status: 'revoked', revokedAt, revokedByUserId: actor.userId },
      );
      await this.audit.record(manager, {
        company: tupleOf(company),
        action: 'invitation_revoked',
        actorSurface: surfaceOf(actor),
        actorUserId: actor.userId,
        invitationId: invitation.id,
        targetEmail: invitation.email,
        previousRole: invitation.role,
      });

      return {
        invitation: this.projectInvitation({
          ...invitation,
          status: 'revoked',
        }),
      };
    });
  }

  async changeMemberRole(
    actor: ClientAreaAgencyActor,
    clientId: string,
    companyContextId: string,
    membershipId: string,
    role: unknown,
  ) {
    const { company } = await this.resolveAgencyCompany(
      this.dataSource.manager,
      actor,
      clientId,
      companyContextId,
    );
    const membership = await this.memberships.changeRole({
      tenantId: company.tenantId,
      companyContextId: company.id,
      membershipId,
      role: typeof role === 'string' ? role : '',
      changedByUserId: actor.userId,
    });

    return {
      member: {
        membershipId: membership.id,
        role: membership.role,
        status: membership.status,
      },
    };
  }

  async revokeMember(
    actor: ClientAreaAgencyActor,
    clientId: string,
    companyContextId: string,
    membershipId: string,
  ) {
    const { company } = await this.resolveAgencyCompany(
      this.dataSource.manager,
      actor,
      clientId,
      companyContextId,
    );
    const membership = await this.memberships.revoke({
      tenantId: company.tenantId,
      companyContextId: company.id,
      membershipId,
      revokedByUserId: actor.userId,
    });

    return {
      member: {
        membershipId: membership.id,
        role: membership.role,
        status: membership.status,
        revokedAt: membership.revokedAt,
      },
    };
  }

  // ─── Public (Client Area) side ────────────────────────────────────────────

  /** Minimal projection for the acceptance page. No internal ids. */
  async preview(token: unknown) {
    assertClientAreaEnabled(this.config);

    const manager = this.dataSource.manager;
    const invitation = await this.findUsableInvitation(manager, token);
    const ref = await this.resolveInvitationCompany(manager, invitation);
    const identities = await this.findIdentitiesByEmail(manager, invitation);

    if (identities.length > 1) throw ambiguous();
    if (await this.isEmailAgencyOperator(manager, invitation, identities)) {
      throw agencyOperator();
    }
    if (
      identities.length === 1 &&
      (await this.hasActiveMembership(manager, invitation, identities[0]))
    ) {
      throw this.memberships.membershipExists();
    }

    return {
      invitation: {
        companyDisplayName: ref.displayName,
        email: invitation.email,
        role: invitation.role,
        roleLabel: CLIENT_AREA_ROLE_LABELS[invitation.role],
        expiresAt: invitation.expiresAt,
        accountStatus: identities.length === 1 ? 'existing' : 'new',
      },
    };
  }

  async accept(
    input: AcceptClientAreaInvitationInput,
    req: Request,
  ): Promise<
    | ClientAreaInvitationAcceptedResponse
    | ClientAreaInvitationAcceptTwoFactorChallenge
  > {
    assertClientAreaEnabled(this.config);

    const client = extractLoginContext(req);
    const manager = this.dataSource.manager;
    const invitation = await this.findUsableInvitation(manager, input.token);
    await this.resolveInvitationCompany(manager, invitation);
    const identities = await this.findIdentitiesByEmail(manager, invitation);

    // Phase 1 — prove who is accepting, outside the transaction (argon2 is
    // slow and must not hold the invitation lock).
    let authenticatedUserId: string | null = null;
    let signup: { passwordHash: string; displayName: string } | null = null;

    if (identities.length > 1) {
      await this.recordBlocked(invitation, 'account_ambiguous');
      throw ambiguous();
    }

    if (await this.isEmailAgencyOperator(manager, invitation, identities)) {
      await this.recordBlocked(invitation, 'agency_operator');
      throw agencyOperator();
    }

    if (identities.length === 1) {
      const identity = identities[0];

      if (input.mode !== 'login') {
        throw clientAreaCodedError(
          ConflictException,
          409,
          CLIENT_AREA_ERROR_CODES.invitationRequiresLogin,
          'This email already has an account. Sign in to accept the invitation.',
        );
      }

      if (input.twoFactorToken) {
        const payload = await this.verifyTwoFactorToken(input.twoFactorToken);
        if (
          payload.invitationId !== invitation.id ||
          payload.tenantId !== invitation.tenantId ||
          payload.sub !== identity.userId
        ) {
          throw this.invalidTwoFactorToken();
        }
        await this.credentials.verifyTwoFactorCode(
          payload.method,
          { tenantId: payload.tenantId, userId: payload.sub },
          typeof input.code === 'string' ? input.code : '',
        );
      } else {
        const password =
          typeof input.password === 'string' ? input.password : '';
        if (!(await this.credentials.verifyPassword(identity, password))) {
          await this.credentials.recordLoginEvent(
            identity.tenantId,
            identity.userId,
            'login_failed',
            client,
            'client_area',
          );
          throw new UnauthorizedException({
            statusCode: 401,
            error: 'Unauthorized',
            message: 'Invalid credentials',
            code: CLIENT_AREA_ERROR_CODES.invalidCredentials,
          });
        }

        // Never a silent downgrade: an identity with 2FA proves it here too.
        if (this.credentials.hasTwoFactorEnabled(identity)) {
          return this.createTwoFactorChallenge(identity, invitation);
        }
      }

      authenticatedUserId = identity.userId;
    } else {
      if (input.mode !== 'signup') {
        throw clientAreaCodedError(
          ConflictException,
          409,
          CLIENT_AREA_ERROR_CODES.invitationRequiresSignup,
          'There is no account for this email yet. Create one to accept the invitation.',
        );
      }

      const displayName =
        typeof input.displayName === 'string' ? input.displayName.trim() : '';
      if (displayName.length < 2 || displayName.length > 120) {
        throw new BadRequestException({
          statusCode: 400,
          error: 'Bad Request',
          message: 'Display name must have 2 to 120 characters.',
        });
      }
      const password = assertClientAreaPasswordPolicy({
        password: input.password,
        confirmation: input.passwordConfirmation,
        email: invitation.emailNormalized,
      });
      signup = {
        passwordHash: await this.credentials.hashPassword(password),
        displayName,
      };
    }

    // Phase 2 — one transaction: invitation, identity, membership, audit.
    const userId = await this.acceptInTransaction(
      invitation.id,
      authenticatedUserId,
      signup,
    );

    // Phase 3 — the person proved possession of the invitation and of the
    // account (or just created it): open the Client Area session directly.
    const identity = await manager
      .getRepository(AgencyUserSecuritySettingsEntity)
      .findOneOrFail({ where: { tenantId: invitation.tenantId, userId } });
    const session = await this.auth.createAuthenticatedSession(
      identity,
      client,
    );

    return { accepted: true, ...session };
  }

  async sendTwoFactorEmail(twoFactorToken: unknown) {
    assertClientAreaEnabled(this.config);

    const payload = await this.verifyTwoFactorToken(twoFactorToken);
    if (payload.method !== 'email') {
      throw this.invalidTwoFactorToken();
    }

    const manager = this.dataSource.manager;
    const invitation = await manager
      .getRepository(ClientAreaInvitationEntity)
      .findOne({
        where: {
          id: payload.invitationId,
          tenantId: payload.tenantId,
          status: 'pending',
        },
      });
    const identity = await manager
      .getRepository(AgencyUserSecuritySettingsEntity)
      .findOne({ where: { tenantId: payload.tenantId, userId: payload.sub } });

    if (
      !invitation ||
      invitation.expiresAt.getTime() <= Date.now() ||
      !identity ||
      normalizeClientAreaEmail(identity.currentEmail) !==
        invitation.emailNormalized
    ) {
      throw this.invalidTwoFactorToken();
    }

    await this.emails.sendTwoFactorCode(identity, this.auth.getProductName());

    return { success: true };
  }

  // ─── Internals ────────────────────────────────────────────────────────────

  private async acceptInTransaction(
    invitationId: string,
    authenticatedUserId: string | null,
    signup: { passwordHash: string; displayName: string } | null,
  ): Promise<string> {
    try {
      return await this.dataSource.transaction(async (manager) => {
        const requested = await manager
          .getRepository(ClientAreaInvitationEntity)
          .findOne({ where: { id: invitationId } });
        if (!requested) throw invitationInvalid();
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `client_area_access:${requested.companyContextId}`,
        ]);
        const invitation = await manager
          .getRepository(ClientAreaInvitationEntity)
          .findOne({
            where: { id: invitationId },
            lock: { mode: 'pessimistic_write' },
          });

        // Loser of a concurrent accept, or revoked/expired meanwhile.
        if (
          !invitation ||
          invitation.status !== 'pending' ||
          invitation.expiresAt.getTime() <= Date.now()
        ) {
          throw invitationInvalid();
        }

        // Serializes identity creation per (tenant, email): two invitations
        // of the same email to different companies cannot both create an
        // identity.
        await manager.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
          `client_area_identity:${invitation.tenantId}:${invitation.emailNormalized}`,
        ]);

        const { inviterSurface } = await this.resolveInvitationCompany(
          manager,
          invitation,
        );
        if (!invitation.contactId) throw invitationInvalid();
        await this.eligibility.assertContactEligibleForCompany(manager, {
          tenantId: invitation.tenantId,
          workspaceId: invitation.workspaceId,
          contactId: invitation.contactId,
          companyContextId: invitation.companyContextId,
        });
        const identities = await this.findIdentitiesByEmail(
          manager,
          invitation,
        );

        if (identities.length > 1) throw ambiguous();

        let userId: string;
        if (authenticatedUserId) {
          if (
            identities.length !== 1 ||
            identities[0].userId !== authenticatedUserId
          ) {
            throw invitationInvalid();
          }
          userId = authenticatedUserId;
        } else {
          if (identities.length !== 0 || !signup) {
            throw clientAreaCodedError(
              ConflictException,
              409,
              CLIENT_AREA_ERROR_CODES.invitationRequiresLogin,
              'This email already has an account. Sign in to accept the invitation.',
            );
          }
          userId = await this.createIdentity(manager, invitation, signup);
        }

        await this.eligibility.linkIdentityInTransaction(manager, {
          tenantId: invitation.tenantId,
          workspaceId: invitation.workspaceId,
          userId,
          contactId: invitation.contactId,
          linkedByUserId: invitation.invitedByUserId,
        });

        if (
          await this.isEmailAgencyOperator(manager, invitation, [
            { userId } as AgencyUserSecuritySettingsEntity,
          ])
        ) {
          throw agencyOperator();
        }

        let membership: ClientAreaMembershipEntity;
        try {
          membership = await this.memberships.grantInTransaction(manager, {
            tenantId: invitation.tenantId,
            companyContextId: invitation.companyContextId,
            userId,
            role: invitation.role,
            moduleLevels: invitation.moduleLevels,
            // The inviter must still be an active operator of the workspace:
            // an invitation of someone who left the agency dies with them.
            grantedByUserId: invitation.invitedByUserId,
            grantorSurface: inviterSurface,
          });
        } catch (error) {
          if (
            hasCode(error, CLIENT_AREA_ERROR_CODES.grantorInvalid) ||
            hasCode(error, CLIENT_AREA_ERROR_CODES.companyUnavailable)
          ) {
            throw invitationInvalid();
          }
          throw error;
        }

        const acceptedAt = new Date();
        const updated = await manager
          .getRepository(ClientAreaInvitationEntity)
          .update(
            { id: invitation.id, status: 'pending' },
            {
              status: 'accepted',
              acceptedAt,
              acceptedUserId: userId,
              acceptedMembershipId: membership.id,
            },
          );
        if (!updated.affected) throw invitationInvalid();

        await this.audit.record(manager, {
          company: invitation,
          action: 'invitation_accepted',
          actorSurface: 'client_area',
          actorUserId: userId,
          invitationId: invitation.id,
          membershipId: membership.id,
          targetUserId: userId,
          targetEmail: invitation.email,
          newRole: invitation.role,
          metadata: { newIdentity: !authenticatedUserId },
        });

        return userId;
      });
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw this.memberships.membershipExists();
      }
      throw error;
    }
  }

  private async createIdentity(
    manager: EntityManager,
    invitation: Pick<
      ClientAreaInvitationEntity,
      'tenantId' | 'emailNormalized'
    >,
    signup: { passwordHash: string; displayName: string },
  ): Promise<string> {
    const security = manager.getRepository(AgencyUserSecuritySettingsEntity);
    const created = await security.save(
      security.create({
        tenantId: invitation.tenantId,
        currentEmail: invitation.emailNormalized,
        passwordHash: signup.passwordHash,
        passwordUpdatedAt: new Date(),
        twoFactorEnabled: false,
        twoFactorMethod: 'authenticator',
        twoFactorSecretEncrypted: null,
        twoFactorPendingSecretEncrypted: null,
        // A fresh `user_id`, never a `workspace_users` row.
        userId: randomUUID(),
      }),
    );

    const profiles = manager.getRepository(AgencyUserProfileEntity);
    await profiles.save(
      profiles.create({
        tenantId: invitation.tenantId,
        userId: created.userId,
        displayName: signup.displayName,
        email: invitation.emailNormalized,
      }),
    );

    return created.userId;
  }

  private async insertInvitation(
    manager: EntityManager,
    input: {
      company: ClientAreaCompanyTuple;
      contactId: string;
      email: string;
      emailNormalized: string;
      role: ClientAreaRole;
      moduleLevels?: ClientAreaModuleLevels;
      token: string;
      invitedByUserId: string;
    },
  ) {
    const repo = manager.getRepository(ClientAreaInvitationEntity);
    return repo.save(
      repo.create({
        tenantId: input.company.tenantId,
        workspaceId: input.company.workspaceId,
        agencyClientId: input.company.agencyClientId,
        companyContextId: input.company.companyContextId,
        contactId: input.contactId,
        email: input.email,
        emailNormalized: input.emailNormalized,
        role: input.role,
        moduleLevels: input.moduleLevels ?? {},
        tokenHash: hashToken(input.token),
        expiresAt: new Date(Date.now() + CLIENT_AREA_INVITATION_TTL_MS),
        status: 'pending',
        invitedByUserId: input.invitedByUserId,
        acceptedUserId: null,
        acceptedMembershipId: null,
        acceptedAt: null,
        revokedByUserId: null,
        revokedAt: null,
        supersededByInvitationId: null,
      }),
    );
  }

  /**
   * Rules shared by invite and resend. Returns whether an identity already
   * exists for the email (administrative information only — no membership
   * is granted before acceptance).
   */
  private async assertInvitable(
    manager: EntityManager,
    company: AgencyClientCompanyContext,
    emailNormalized: string,
  ): Promise<boolean> {
    const probe = {
      tenantId: company.tenantId,
      companyContextId: company.id,
      emailNormalized,
    };
    const identities = await this.findIdentitiesByEmail(manager, probe);

    if (identities.length > 1) throw ambiguous();
    if (await this.isEmailAgencyOperator(manager, probe, identities)) {
      throw agencyOperator();
    }
    if (
      identities.length === 1 &&
      (await this.hasActiveMembership(manager, probe, identities[0]))
    ) {
      throw this.memberships.membershipExists();
    }

    return identities.length === 1;
  }

  /** The Owner gets one generic refusal where the Agency sees the reason. */
  private async assertInvitableFor(
    actor: ClientAreaInvitationActor,
    manager: EntityManager,
    company: AgencyClientCompanyContext,
    emailNormalized: string,
  ): Promise<boolean> {
    try {
      return await this.assertInvitable(manager, company, emailNormalized);
    } catch (error) {
      if (
        isClientActor(actor) &&
        (hasCode(error, CLIENT_AREA_ERROR_CODES.identityIsAgencyOperator) ||
          hasCode(error, CLIENT_AREA_ERROR_CODES.accountAmbiguous))
      )
        throw inviteeUnavailable();
      throw error;
    }
  }

  private async assertContactInvitable(
    actor: ClientAreaInvitationActor,
    manager: EntityManager,
    company: AgencyClientCompanyContext,
    contactId: string,
    emailNormalized: string,
  ) {
    const [identity] = await this.findIdentitiesByEmail(manager, {
      tenantId: company.tenantId,
      emailNormalized,
    });
    const free = await invitableContactIds(
      manager,
      company.tenantId,
      [contactId],
      emailNormalized,
      identity?.userId ?? null,
    );
    if (free.has(contactId)) return;
    if (isClientActor(actor)) throw inviteeUnavailable();
    throw clientAreaCodedError(
      ConflictException,
      409,
      CLIENT_AREA_ERROR_CODES.identityContactConflict,
      'This CRM person already has a login or a pending invitation with another email.',
    );
  }

  private async assertStoredInvitationContact(
    manager: EntityManager,
    company: AgencyClientCompanyContext,
    invitation: ClientAreaInvitationEntity,
  ): Promise<string> {
    if (!invitation.contactId) {
      throw clientAreaCodedError(
        ConflictException,
        409,
        CLIENT_AREA_ERROR_CODES.contactIneligible,
        'Legacy invitations without a CRM person cannot be resent. Create a new invitation from the contact.',
      );
    }
    await this.eligibility.assertContactEligibleForCompany(manager, {
      tenantId: company.tenantId,
      workspaceId: company.workspaceId,
      contactId: invitation.contactId,
      companyContextId: company.id,
    });
    return invitation.contactId;
  }

  /** Resolve the CRM person first; the delivery address is then derived. */
  private async resolveInvitationContact(
    manager: EntityManager,
    company: AgencyClientCompanyContext,
    input: { contactId?: unknown; email?: unknown },
  ): Promise<{ contactId: string; email: string; emailNormalized: string }> {
    let contactId =
      typeof input.contactId === 'string' ? input.contactId : null;
    if (contactId && !isUuid(contactId)) contactId = null;
    if (!contactId) {
      const email = typeof input.email === 'string' ? input.email.trim() : '';
      const emailNormalized = normalizeClientAreaEmail(email);
      if (!EMAIL_PATTERN.test(email) || email.length > 160) {
        throw clientAreaCodedError(
          BadRequestException,
          400,
          CLIENT_AREA_ERROR_CODES.emailInvalid,
          'Invalid email.',
        );
      }
      const candidates = await manager
        .getRepository(ContactMethodEntity)
        .createQueryBuilder('method')
        .innerJoin(
          ContactEntity,
          'contact',
          `contact.id = method.contact_id AND contact.tenant_id = method.tenant_id AND contact.workspace_id = method.workspace_id`,
        )
        .where('method.tenant_id = :tenantId', { tenantId: company.tenantId })
        .andWhere('method.workspace_id = :workspaceId', {
          workspaceId: company.workspaceId,
        })
        .andWhere(
          `method.type = 'email' AND LOWER(BTRIM(method.value)) = :email`,
          { email: emailNormalized },
        )
        .andWhere(`contact.type = 'person'`)
        .select('contact.id', 'contactId')
        .getRawMany<{ contactId: string }>();
      const eligible = await Promise.all(
        candidates.map(async (candidate) => {
          try {
            await this.eligibility.assertContactEligibleForCompany(manager, {
              tenantId: company.tenantId,
              workspaceId: company.workspaceId,
              contactId: candidate.contactId,
              companyContextId: company.id,
            });
            return candidate.contactId;
          } catch {
            return null;
          }
        }),
      );
      const exact = [
        ...new Set(eligible.filter((id): id is string => Boolean(id))),
      ];
      if (exact.length !== 1) {
        throw clientAreaCodedError(
          ConflictException,
          409,
          CLIENT_AREA_ERROR_CODES.contactIneligible,
          'Email must resolve to exactly one eligible CRM person.',
        );
      }
      contactId = exact[0];
    }
    await this.eligibility.assertContactEligibleForCompany(manager, {
      tenantId: company.tenantId,
      workspaceId: company.workspaceId,
      contactId,
      companyContextId: company.id,
    });
    const methods = await manager.getRepository(ContactMethodEntity).find({
      where: {
        tenantId: company.tenantId,
        workspaceId: company.workspaceId,
        contactId,
        type: 'email',
      },
      order: { isPrimary: 'DESC', createdAt: 'ASC' },
    });
    const method = methods.find((candidate) =>
      EMAIL_PATTERN.test(candidate.value.trim()),
    );
    if (!method) {
      throw clientAreaCodedError(
        BadRequestException,
        400,
        CLIENT_AREA_ERROR_CODES.contactEmailUnavailable,
        'The CRM person needs a valid email before an invitation can be sent.',
      );
    }
    const email = method.value.trim();
    return {
      contactId,
      email,
      emailNormalized: normalizeClientAreaEmail(email),
    };
  }

  private findIdentitiesByEmail(
    manager: EntityManager,
    invitation: { tenantId: string; emailNormalized: string },
  ) {
    return manager
      .getRepository(AgencyUserSecuritySettingsEntity)
      .createQueryBuilder('identity')
      .where('identity.tenant_id = :tenantId', {
        tenantId: invitation.tenantId,
      })
      .andWhere('LOWER(BTRIM(identity.current_email)) = :email', {
        email: invitation.emailNormalized,
      })
      .getMany();
  }

  /**
   * Agency operator XOR Client Area member (CA0 §C): refused when any
   * identity with the email is an active Agency user, or when the email has
   * an active or pending Agency seat in the tenant.
   */
  private async isEmailAgencyOperator(
    manager: EntityManager,
    invitation: { tenantId: string; emailNormalized: string },
    identities: Array<Pick<AgencyUserSecuritySettingsEntity, 'userId'>>,
  ) {
    for (const identity of identities) {
      if (
        await this.memberships.isAgencyOperator(
          manager,
          invitation.tenantId,
          identity.userId,
        )
      ) {
        return true;
      }
    }

    return manager
      .getRepository(AgencyWorkspaceUserEntity)
      .createQueryBuilder('seat')
      .where('seat.tenant_id = :tenantId', { tenantId: invitation.tenantId })
      .andWhere('LOWER(BTRIM(seat.email)) = :email', {
        email: invitation.emailNormalized,
      })
      .andWhere("seat.status IN ('active','invited')")
      .getExists();
  }

  private hasActiveMembership(
    manager: EntityManager,
    invitation: { tenantId: string; companyContextId: string },
    identity: Pick<AgencyUserSecuritySettingsEntity, 'userId'>,
  ) {
    return manager.getRepository(ClientAreaMembershipEntity).exists({
      where: {
        tenantId: invitation.tenantId,
        companyContextId: invitation.companyContextId,
        userId: identity.userId,
        status: 'active',
      },
    });
  }

  private async findUsableInvitation(manager: EntityManager, token: unknown) {
    if (typeof token !== 'string' || !/^[0-9a-f]{64}$/.test(token)) {
      throw invitationInvalid();
    }

    const invitation = await manager
      .getRepository(ClientAreaInvitationEntity)
      .findOne({ where: { tokenHash: hashToken(token) } });

    if (
      !invitation ||
      invitation.status !== 'pending' ||
      invitation.expiresAt.getTime() <= Date.now()
    ) {
      throw invitationInvalid();
    }

    return invitation;
  }

  /**
   * The invitation's company must still be usable and its inviter still an
   * active operator of the workspace; any failure is the generic
   * "invalid invitation".
   */
  private async resolveInvitationCompany(
    manager: EntityManager,
    invitation: ClientAreaInvitationEntity,
  ): Promise<InvitationCompanyRef> {
    try {
      const { company, organization } =
        await this.memberships.findUsableCompany(
          manager,
          invitation.tenantId,
          invitation.companyContextId,
        );

      if (
        company.workspaceId !== invitation.workspaceId ||
        company.agencyClientId !== invitation.agencyClientId
      ) {
        throw invitationInvalid();
      }

      // F4: identities are Agency operator XOR Client Area member, so the
      // inviter is one or the other; a Client Owner who lost ownership (or
      // left) takes the invitation along, like an operator who left.
      const inviterSurface = (await this.memberships.isAgencyOperator(
        manager,
        invitation.tenantId,
        invitation.invitedByUserId,
      ))
        ? 'agency'
        : 'client_area';
      if (inviterSurface === 'agency') {
        await this.memberships.assertAgencyActor(
          manager,
          invitation.tenantId,
          invitation.workspaceId,
          invitation.invitedByUserId,
        );
      } else {
        await this.memberships.assertClientOwner(
          manager,
          invitation.tenantId,
          invitation.companyContextId,
          invitation.invitedByUserId,
        );
      }

      return {
        company,
        displayName: companyDisplayName(organization),
        inviterSurface,
      };
    } catch (error) {
      if (error instanceof HttpException) throw invitationInvalid();
      throw error;
    }
  }

  /**
   * The Company Context named by the Agency route, only if it belongs to an
   * Agency Client of the operator's own tenant/workspace — the path ids are a
   * request, the operator's JWT scope decides.
   */
  private async resolveAgencyCompany(
    manager: EntityManager,
    actor: ClientAreaInvitationActor,
    clientId: string,
    companyContextId: string,
    options: { requireUsable?: boolean } = {},
  ): Promise<CompanyRef> {
    if (
      !isUuid(clientId) ||
      !isUuid(companyContextId) ||
      !isUuid(actor.tenantId) ||
      !isUuid(actor.workspaceId) ||
      // F4: a Client Owner reaches only the company of its membership.
      (isClientActor(actor) &&
        (actor.companyContextId !== companyContextId ||
          actor.agencyClientId !== clientId))
    ) {
      throw companyUnavailable();
    }

    const company = await manager
      .getRepository(AgencyClientCompanyContext)
      .findOne({
        where: {
          id: companyContextId,
          tenantId: actor.tenantId,
          workspaceId: actor.workspaceId,
          agencyClientId: clientId,
        },
        lock:
          options.requireUsable && manager.queryRunner?.isTransactionActive
            ? { mode: 'pessimistic_write' }
            : undefined,
      });

    if (!company) {
      throw companyUnavailable();
    }

    if (options.requireUsable) {
      const { organization } = await this.memberships.findUsableCompany(
        manager,
        company.tenantId,
        company.id,
      );
      return { company, displayName: companyDisplayName(organization) };
    }

    const organization = await manager.getRepository(ContactEntity).findOne({
      where: {
        id: company.companyContactId,
        tenantId: company.tenantId,
        workspaceId: company.workspaceId,
      },
    });

    return {
      company,
      displayName: organization ? companyDisplayName(organization) : 'Empresa',
    };
  }

  /**
   * Agency operator of the company's workspace, or (F4) the active Client
   * Owner of this company, bound to the membership of the session.
   */
  private async assertInviter(
    manager: EntityManager,
    actor: ClientAreaInvitationActor,
    company: AgencyClientCompanyContext,
  ) {
    if (isClientActor(actor)) {
      await this.memberships.assertClientOwner(
        manager,
        actor.tenantId,
        company.id,
        actor.userId,
        actor.membershipId,
      );
      return;
    }
    await this.memberships.assertAgencyActor(
      manager,
      actor.tenantId,
      company.workspaceId,
      actor.userId,
    );
  }

  private async runInvitationTransaction<T>(
    work: (manager: EntityManager) => Promise<T>,
  ): Promise<T> {
    try {
      return await this.dataSource.transaction(work);
    } catch (error) {
      // Concurrent invite for the same (company, email) lost the race
      // against the partial unique index of pending invitations.
      if (isUniqueViolation(error)) {
        throw clientAreaCodedError(
          ConflictException,
          409,
          CLIENT_AREA_ERROR_CODES.invitationPending,
          'There is already a pending invitation for this email. Resend it instead.',
        );
      }
      throw error;
    }
  }

  private async deliver(
    invitation: ClientAreaInvitationEntity,
    token: string,
    ref: CompanyRef,
  ): Promise<'sent' | 'failed'> {
    try {
      await this.emails.sendInvitation({
        tenantId: invitation.tenantId,
        workspaceId: invitation.workspaceId,
        to: invitation.email,
        token,
        companyDisplayName: ref.displayName,
        role: invitation.role,
        expiresAt: invitation.expiresAt,
      });
      return 'sent';
    } catch (error) {
      // The invitation is committed; the operator sees the failure and can
      // resend (which issues a new token).
      this.logger.warn(
        `Client Area invitation ${invitation.id} email failed: ${(error as Error)?.message}`,
      );
      return 'failed';
    }
  }

  private async recordBlocked(
    invitation: ClientAreaInvitationEntity,
    reason: 'account_ambiguous' | 'agency_operator',
  ) {
    this.logger.warn(
      `Client Area invitation ${invitation.id} acceptance blocked: ${reason}`,
    );
    await this.dataSource.transaction((manager) =>
      this.audit.record(manager, {
        company: invitation,
        action: 'invitation_acceptance_blocked',
        actorSurface: 'client_area',
        actorUserId: null,
        invitationId: invitation.id,
        targetEmail: invitation.email,
        metadata: { reason },
      }),
    );
  }

  private projectInvitation(
    invitation: Pick<
      ClientAreaInvitationEntity,
      'id' | 'email' | 'role' | 'status' | 'expiresAt' | 'createdAt'
    >,
  ) {
    return {
      invitationId: invitation.id,
      email: invitation.email,
      role: invitation.role,
      status: invitation.status,
      expiresAt: invitation.expiresAt,
      createdAt: invitation.createdAt,
    };
  }

  private async createTwoFactorChallenge(
    identity: AgencyUserSecuritySettingsEntity,
    invitation: ClientAreaInvitationEntity,
  ): Promise<ClientAreaInvitationAcceptTwoFactorChallenge> {
    const method = this.credentials.getTwoFactorMethod(identity);

    if (method === 'email') {
      await this.emails.sendTwoFactorCode(identity, this.auth.getProductName());
    }

    const payload: ClientAreaInvitationTwoFactorTokenPayload = {
      sub: identity.userId,
      tenantId: identity.tenantId,
      invitationId: invitation.id,
      typ: CLIENT_AREA_INVITATION_TWO_FACTOR_TOKEN_TYPE,
      method,
    };

    return {
      requiresTwoFactor: true,
      method,
      twoFactorToken: await this.jwtService.signAsync(payload, {
        secret: this.auth.getAccessSecret(),
        expiresIn: TWO_FACTOR_TOKEN_TTL,
        algorithm: 'HS256',
      }),
    };
  }

  private async verifyTwoFactorToken(
    token: unknown,
  ): Promise<ClientAreaInvitationTwoFactorTokenPayload> {
    try {
      if (typeof token !== 'string') throw new Error('missing');
      const payload =
        await this.jwtService.verifyAsync<ClientAreaInvitationTwoFactorTokenPayload>(
          token,
          { secret: this.auth.getAccessSecret(), algorithms: ['HS256'] },
        );

      if (
        payload.typ !== CLIENT_AREA_INVITATION_TWO_FACTOR_TOKEN_TYPE ||
        !isUuid(payload.sub) ||
        !isUuid(payload.tenantId) ||
        !isUuid(payload.invitationId) ||
        (payload.method !== 'email' && payload.method !== 'authenticator')
      ) {
        throw new Error('invalid_client_area_invite_2fa_token');
      }

      return payload;
    } catch {
      throw this.invalidTwoFactorToken();
    }
  }

  private invalidTwoFactorToken() {
    return new UnauthorizedException({
      statusCode: 401,
      error: 'Unauthorized',
      message: 'Invalid 2FA token',
      code: CLIENT_AREA_ERROR_CODES.sessionInvalid,
    });
  }
}

function hashToken(token: string) {
  return createHash('sha256').update(token).digest('hex');
}

function tupleOf(company: AgencyClientCompanyContext): ClientAreaCompanyTuple {
  return {
    tenantId: company.tenantId,
    workspaceId: company.workspaceId,
    agencyClientId: company.agencyClientId,
    companyContextId: company.id,
  };
}
