import { BadRequestException, ConflictException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import type { AgencyClientCompanyContext } from '../../clients/entities/agency-client-company-context.entity';
import { ContactCompanyLinkEntity } from '../../contacts/entities/contact-company-link.entity';
import { ContactMethodEntity } from '../../contacts/entities/contact-method.entity';
import { ContactTagAssignmentEntity } from '../../contacts/entities/contact-tag-assignment.entity';
import { ContactTagEntity } from '../../contacts/entities/contact-tag.entity';
import { ContactEntity } from '../../contacts/entities/contact.entity';
import {
  CLIENT_AREA_ERROR_CODES,
  normalizeClientAreaEmail,
} from '../client-area.types';
import { ClientAreaIdentityContactEntity } from '../entities/client-area-identity-contact.entity';
import { clientAreaCodedError } from './client-area-membership.service';

export const CLIENT_AREA_INVITEE_TAG = 'Usuário do cliente';
export const CLIENT_AREA_CONTACT_SOURCE = 'client_area';

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export type ClientAreaInvitee = {
  email: string;
  emailNormalized: string;
  firstName: string;
  lastName: string;
  jobTitle: string | null;
};

/** One answer for every email the Owner may not learn anything about (D12). */
export function inviteeUnavailable() {
  return clientAreaCodedError(
    ConflictException,
    409,
    CLIENT_AREA_ERROR_CODES.inviteeUnavailable,
    'This email cannot be invited. Contact your agency.',
  );
}

const text = (value: unknown) =>
  typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : '';

/** Validates the Owner's input before any lookup: errors never depend on data. */
export function parseClientAreaInvitee(input: {
  email?: unknown;
  firstName?: unknown;
  lastName?: unknown;
  jobTitle?: unknown;
}): ClientAreaInvitee {
  const email = typeof input.email === 'string' ? input.email.trim() : '';
  if (!EMAIL_PATTERN.test(email) || email.length > 160) {
    throw clientAreaCodedError(
      BadRequestException,
      400,
      CLIENT_AREA_ERROR_CODES.emailInvalid,
      'Invalid email.',
    );
  }
  const firstName = text(input.firstName);
  const lastName = text(input.lastName);
  const jobTitle = text(input.jobTitle);
  if (
    !firstName ||
    !lastName ||
    firstName.length > 80 ||
    lastName.length > 120 ||
    jobTitle.length > 120
  ) {
    throw clientAreaCodedError(
      BadRequestException,
      400,
      CLIENT_AREA_ERROR_CODES.inviteeInvalid,
      'First name and last name are required.',
    );
  }
  return {
    email,
    emailNormalized: normalizeClientAreaEmail(email),
    firstName,
    lastName,
    jobTitle: jobTitle || null,
  };
}

/**
 * F3 (D12) — the CRM person behind an Owner's invitation: the one the existing
 * login already points to; else a person of this company with the email; else a
 * person of the workspace (linked here); else a new one. An existing person is
 * never edited. Nothing writes `leadflow_contact_companies`, so the person does
 * not enter the company's LeadFlow CRM.
 *
 * Runs inside the invitation transaction, under the (tenant, email) lock.
 */
export async function ensureClientAreaInviteeContact(
  manager: EntityManager,
  company: AgencyClientCompanyContext,
  invitee: ClientAreaInvitee,
  invitedByUserId: string,
  identityUserId: string | null,
): Promise<string> {
  const scope = {
    tenantId: company.tenantId,
    workspaceId: company.workspaceId,
  };
  const identityContacts = manager.getRepository(
    ClientAreaIdentityContactEntity,
  );
  // Acceptance requires an existing login to keep its own person.
  const own = identityUserId
    ? await identityContacts.findOne({
        where: {
          tenantId: company.tenantId,
          userId: identityUserId,
          status: 'active',
        },
      })
    : null;
  if (own) {
    const usable =
      own.workspaceId === company.workspaceId &&
      (await manager.getRepository(ContactEntity).exists({
        where: {
          ...scope,
          id: own.contactId,
          type: 'person',
          status: 'active',
        },
      }));
    if (!usable) throw inviteeUnavailable();
    await linkToCompany(manager, company, own.contactId, false);
    return own.contactId;
  }

  // A person already bound to another login cannot be bound to this one.
  const [found] = await manager.query<Array<{ id: string }>>(
    `SELECT c.id FROM contacts c
       JOIN contact_methods m ON m.contact_id = c.id
         AND m.tenant_id = c.tenant_id AND m.workspace_id = c.workspace_id
       LEFT JOIN contact_company_links l ON l.person_contact_id = c.id
         AND l.company_contact_id = $4 AND l.status = 'active'
      WHERE c.tenant_id = $1 AND c.workspace_id = $2
        AND c.type = 'person' AND c.status = 'active'
        AND m.type = 'email' AND LOWER(BTRIM(m.value)) = $3
        AND NOT EXISTS (SELECT 1 FROM client_area_identity_contacts i
          WHERE i.tenant_id = c.tenant_id AND i.contact_id = c.id
            AND i.status = 'active')
      ORDER BY (l.id IS NULL), c.created_at, c.id
      LIMIT 1`,
    [
      company.tenantId,
      company.workspaceId,
      invitee.emailNormalized,
      company.companyContactId,
    ],
  );
  if (found) {
    await linkToCompany(manager, company, found.id, false);
    return found.id;
  }

  const contacts = manager.getRepository(ContactEntity);
  const person = await contacts.save(
    contacts.create({
      ...scope,
      type: 'person',
      displayName: `${invitee.firstName} ${invitee.lastName}`.slice(0, 160),
      firstName: invitee.firstName,
      lastName: invitee.lastName,
      jobTitle: invitee.jobTitle,
      companyContactId: company.companyContactId,
      source: CLIENT_AREA_CONTACT_SOURCE,
      lifecycleStage: 'customer',
      lifecycleStages: ['customer'],
      status: 'active',
      ownerUserId: null,
      createdByUserId: invitedByUserId,
    }),
  );
  await manager.getRepository(ContactMethodEntity).insert({
    ...scope,
    contactId: person.id,
    type: 'email',
    value: invitee.email,
    isPrimary: true,
  });
  await linkToCompany(manager, company, person.id, true);
  await tagAsClientUser(manager, scope, person.id);
  return person.id;
}

async function linkToCompany(
  manager: EntityManager,
  company: AgencyClientCompanyContext,
  personContactId: string,
  isPrimary: boolean,
) {
  const links = manager.getRepository(ContactCompanyLinkEntity);
  const key = {
    tenantId: company.tenantId,
    workspaceId: company.workspaceId,
    personContactId,
    companyContactId: company.companyContactId,
  };
  const link = await links.findOne({ where: key });
  if (link?.status === 'active') return;
  if (link) {
    await links.update(
      { id: link.id },
      {
        status: 'active',
        isPrimary: false,
        linkedAt: new Date(),
        unlinkedAt: null,
      },
    );
    return;
  }
  await links.insert({
    ...key,
    isPrimary,
    status: 'active',
    linkedAt: new Date(),
  });
}

async function tagAsClientUser(
  manager: EntityManager,
  scope: { tenantId: string; workspaceId: string },
  contactId: string,
) {
  const tags = manager.getRepository(ContactTagEntity);
  await tags
    .createQueryBuilder()
    .insert()
    .values({ ...scope, name: CLIENT_AREA_INVITEE_TAG })
    .orIgnore()
    .execute();
  const tag = await tags.findOneByOrFail({
    workspaceId: scope.workspaceId,
    name: CLIENT_AREA_INVITEE_TAG,
  });
  await manager
    .getRepository(ContactTagAssignmentEntity)
    .insert({ ...scope, contactId, tagId: tag.id });
}
