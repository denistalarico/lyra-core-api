import {
  BadRequestException,
  Injectable,
  ConflictException,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  type EntityManager,
  In,
  IsNull,
  QueryFailedError,
  Repository,
} from 'typeorm';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import { FilesService } from '../../common/files/files.service';
import { ContactEntity } from '../contacts/entities/contact.entity';
import { LeadFlowContactCompanyEntity } from '../contacts/entities/leadflow-contact-company.entity';
import {
  assertLeadFlowContactCompany,
  leadFlowContactCompany,
} from '../contacts/leadflow-contact-company-scope';
import { ContactListEntity } from '../contacts/entities/contact-list.entity';
import {
  belongsToCompany,
  canHoldCompanyFolders,
  companyFolderContext,
  ensureCompanyRootList,
  isUniqueViolation,
  loadCompanyLists,
  syncCompanyListTree,
} from '../contacts/leadflow-company-lists';
import { ContactListMemberEntity } from '../contacts/entities/contact-list-member.entity';
import { CreateContactListDto } from '../contacts/dto/create-contact-list.dto';
import { PatchContactListDto } from '../contacts/dto/patch-contact-list.dto';
import type { RequestContext } from '../../common/context/request-context.interface';
import { CreateContactDto } from '../contacts/dto/create-contact.dto';
import { PatchContactDto } from '../contacts/dto/patch-contact.dto';
import { ContactMethodEntity } from '../contacts/entities/contact-method.entity';
import { ContactAddressEntity } from '../contacts/entities/contact-address.entity';
import { ContactTagEntity } from '../contacts/entities/contact-tag.entity';
import { ContactSegmentEntity } from '../contacts/entities/contact-segment.entity';
import { ContactTagAssignmentEntity } from '../contacts/entities/contact-tag-assignment.entity';
import { ContactCompanyLinkEntity } from '../contacts/entities/contact-company-link.entity';
import {
  AgencyBankEntity,
  AgencyContactBankAccountEntity,
  AgencyContactIdentificationTypeEntity,
  AgencyContactProfileEntity,
  AgencyContactSourceEntity,
} from './entities/agency-contact-details.entities';
import {
  CreateAgencyBankDto,
  CreateAgencyContactBankAccountDto,
  CreateAgencyContactIdentificationTypeDto,
  CreateAgencyContactSourceDto,
  UpdateAgencyBankDto,
  UpdateAgencyContactBankAccountDto,
  UpdateAgencyContactIdentificationTypeDto,
  UpdateAgencyContactProfileDto,
  UpdateAgencyContactSourceDto,
} from './dto/agency-contact-details.dto';
import { CreateContactMethodDto } from '../contacts/dto/create-contact-method.dto';
import { PatchContactMethodDto } from '../contacts/dto/patch-contact-method.dto';
import { CreateContactAddressDto } from '../contacts/dto/create-contact-address.dto';
import { PatchContactAddressDto } from '../contacts/dto/patch-contact-address.dto';
import { CreateLeadFlowContactDto } from './dto/create-leadflow-contact.dto';
import { CreateContactTagDto } from '../contacts/dto/create-contact-tag.dto';
import { PatchContactTagDto } from '../contacts/dto/patch-contact-tag.dto';
import { CreateContactSegmentDto } from '../contacts/dto/create-contact-segment.dto';
import { PatchContactSegmentDto } from '../contacts/dto/patch-contact-segment.dto';
import { UpdateContactCompanyLinkDto } from '../contacts/dto/contact-company-link.dto';
import { ClientAreaMembershipService } from '../client-area/services/client-area-membership.service';
import { CLIENT_AREA_ACTOR_ROLE } from '../client-area/client-area.types';
import { syncAgencySelfContact } from './agency-self-contact';

const AGENCY_CONNECTION = 'agency';

type ListAgencyContactsQuery = {
  q?: string;
  type?: string;
  status?: string;
  lifecycleStage?: string;
  source?: string;
  listId?: string;
  limit?: string;
  offset?: string;
};

type DeleteListOptions = {
  contactAction?: 'detach' | 'move';
  targetListId?: string;
};

@Injectable()
export class AgencyContactsService {
  constructor(
    @InjectDataSource(AGENCY_CONNECTION)
    private readonly dataSource: DataSource,

    @InjectRepository(ContactEntity, AGENCY_CONNECTION)
    private readonly contactsRepo: Repository<ContactEntity>,

    @InjectRepository(ContactListEntity, AGENCY_CONNECTION)
    private readonly listsRepo: Repository<ContactListEntity>,

    @InjectRepository(ContactListMemberEntity, AGENCY_CONNECTION)
    private readonly listMembersRepo: Repository<ContactListMemberEntity>,

    @InjectRepository(ContactMethodEntity, AGENCY_CONNECTION)
    private readonly methodsRepo: Repository<ContactMethodEntity>,

    @InjectRepository(ContactAddressEntity, AGENCY_CONNECTION)
    private readonly addressesRepo: Repository<ContactAddressEntity>,

    @InjectRepository(ContactTagEntity, AGENCY_CONNECTION)
    private readonly tagsRepo: Repository<ContactTagEntity>,

    @InjectRepository(ContactSegmentEntity, AGENCY_CONNECTION)
    private readonly segmentsRepo: Repository<ContactSegmentEntity>,

    @InjectRepository(ContactTagAssignmentEntity, AGENCY_CONNECTION)
    private readonly tagAssignmentsRepo: Repository<ContactTagAssignmentEntity>,

    @InjectRepository(ContactCompanyLinkEntity, AGENCY_CONNECTION)
    private readonly companyLinksRepo: Repository<ContactCompanyLinkEntity>,

    @InjectRepository(AgencyContactProfileEntity, AGENCY_CONNECTION)
    private readonly profilesRepo: Repository<AgencyContactProfileEntity>,

    @InjectRepository(AgencyContactIdentificationTypeEntity, AGENCY_CONNECTION)
    private readonly identificationTypesRepo: Repository<AgencyContactIdentificationTypeEntity>,

    @InjectRepository(AgencyContactSourceEntity, AGENCY_CONNECTION)
    private readonly contactSourcesRepo: Repository<AgencyContactSourceEntity>,

    @InjectRepository(AgencyBankEntity, AGENCY_CONNECTION)
    private readonly banksRepo: Repository<AgencyBankEntity>,

    @InjectRepository(AgencyContactBankAccountEntity, AGENCY_CONNECTION)
    private readonly bankAccountsRepo: Repository<AgencyContactBankAccountEntity>,

    private readonly filesService: FilesService,
    @Optional()
    private readonly clientAreaMemberships?: ClientAreaMembershipService,
  ) {}

  private requireWorkspaceId(ctx: RequestContext) {
    if (!ctx.workspaceId) {
      throw new BadRequestException('Workspace context is required.');
    }

    return ctx.workspaceId;
  }

  private optionalString(value?: string | null) {
    const normalized = value?.trim();

    return normalized ? normalized : null;
  }

  private nullableString(value?: string | null) {
    const normalized = value?.trim();

    return normalized ? normalized : null;
  }

  private normalizeCode(value: string) {
    return value.trim().toUpperCase().replace(/\s+/g, '_');
  }

  private async ensureDefaultIdentificationTypes(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const defaults = [
      { name: 'CPF', code: 'CPF', position: 10 },
      { name: 'CNPJ', code: 'CNPJ', position: 20 },
      { name: 'EIN', code: 'EIN', position: 30 },
      { name: 'Passaporte', code: 'PASSPORT', position: 40 },
      { name: 'ID', code: 'ID', position: 50 },
    ];

    for (const item of defaults) {
      const existing = await this.identificationTypesRepo.findOne({
        where: {
          tenantId: ctx.tenantId,
          workspaceId,
          code: item.code,
        },
      });

      if (existing) {
        let changed = false;

        if (!existing.isSystem) {
          existing.isSystem = true;
          changed = true;
        }

        if (!existing.isProtected) {
          existing.isProtected = true;
          changed = true;
        }

        if (existing.position !== item.position) {
          existing.position = item.position;
          changed = true;
        }

        if (existing.name !== item.name) {
          existing.name = item.name;
          changed = true;
        }

        if (changed) {
          await this.identificationTypesRepo.save(existing);
        }

        continue;
      }

      await this.identificationTypesRepo.save(
        this.identificationTypesRepo.create({
          tenantId: ctx.tenantId,
          workspaceId,
          name: item.name,
          code: item.code,
          isSystem: true,
          isProtected: true,
          position: item.position,
        }),
      );
    }
  }

  private async ensureDefaultContactSources(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const defaults = [
      { name: 'Manual', code: 'manual', position: 10 },
      { name: 'WhatsApp', code: 'whatsapp', position: 20 },
      { name: 'Instagram', code: 'instagram', position: 30 },
      { name: 'Facebook', code: 'facebook', position: 40 },
      { name: 'Meta Ads', code: 'meta_ads', position: 50 },
      { name: 'Google Ads', code: 'google_ads', position: 60 },
      { name: 'LinkedIn', code: 'linkedin', position: 70 },
      { name: 'TikTok', code: 'tiktok', position: 80 },
      { name: 'Webchat', code: 'webchat', position: 90 },
      { name: 'Form', code: 'form', position: 100 },
      { name: 'Importação', code: 'import', position: 110 },
      { name: 'Indicação', code: 'referral', position: 120 },
      { name: 'E-mail', code: 'email', position: 130 },
      { name: 'Outro', code: 'other', position: 140 },
    ];

    for (const item of defaults) {
      const existing = await this.contactSourcesRepo.findOne({
        where: {
          tenantId: ctx.tenantId,
          workspaceId,
          agencyClientId: IsNull(),
          code: item.code,
        },
      });

      if (existing) {
        let changed = false;

        if (!existing.isSystem) {
          existing.isSystem = true;
          changed = true;
        }

        if (!existing.isProtected) {
          existing.isProtected = true;
          changed = true;
        }

        if (existing.position !== item.position) {
          existing.position = item.position;
          changed = true;
        }

        if (existing.name !== item.name) {
          existing.name = item.name;
          changed = true;
        }

        if (changed) {
          await this.contactSourcesRepo.save(existing);
        }

        continue;
      }

      await this.contactSourcesRepo.save(
        this.contactSourcesRepo.create({
          tenantId: ctx.tenantId,
          workspaceId,
          name: item.name,
          code: item.code,
          isSystem: true,
          isProtected: true,
          position: item.position,
        }),
      );
    }
  }

  /**
   * Client the custom origins belong to: the selected client in a LeadFlow
   * client context, otherwise null (Agency scope). Fails closed on an
   * incomplete client context.
   */
  private contactSourceClientId(ctx: RequestContext): string | null {
    if (
      ctx.managedContext?.productKey !== 'leadflow' ||
      ctx.managedContext.operatingMode !== 'client'
    ) {
      // The client surface never falls back to the Agency's origins.
      if (ctx.role === CLIENT_AREA_ACTOR_ROLE)
        throw new NotFoundException('Contact source not found.');
      return null;
    }
    return resolveCompanyAwareScope(ctx).agencyClientId;
  }

  /** System origins are shared; custom ones only by their owner (client or Agency). */
  private visibleContactSourcesWhere(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const clientId = this.contactSourceClientId(ctx);
    const base = { tenantId: ctx.tenantId, workspaceId };
    return clientId
      ? [
          { ...base, isSystem: true, agencyClientId: IsNull() },
          { ...base, agencyClientId: clientId },
        ]
      : [{ ...base, agencyClientId: IsNull() }];
  }

  private findVisibleContactSources(ctx: RequestContext) {
    return this.contactSourcesRepo.find({
      where: this.visibleContactSourcesWhere(ctx),
      order: { position: 'ASC', name: 'ASC' },
    });
  }

  async listContactSources(ctx: RequestContext) {
    await this.ensureDefaultContactSources(ctx);

    return this.findVisibleContactSources(ctx);
  }

  async createContactSource(
    ctx: RequestContext,
    dto: CreateAgencyContactSourceDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const clientId = this.contactSourceClientId(ctx);

    const code = this.normalizeCode(dto.code);

    // A client cannot shadow a system origin (nor repeat its own). The check is
    // case-insensitive because system codes are lowercase and custom ones uppercase.
    await this.ensureDefaultContactSources(ctx);
    const visible = await this.findVisibleContactSources(ctx);
    if (visible.some((item) => item.code.toLowerCase() === code.toLowerCase()))
      throw new ConflictException('Contact source already exists.');

    try {
      return await this.contactSourcesRepo.save(
        this.contactSourcesRepo.create({
          tenantId: ctx.tenantId,
          workspaceId,
          agencyClientId: clientId,
          name: dto.name.trim(),
          code,
          isSystem: false,
          isProtected: false,
          position: 1000,
        }),
      );
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException('Contact source already exists.');
      throw error;
    }
  }

  private async findOwnContactSource(ctx: RequestContext, id: string) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const clientId = this.contactSourceClientId(ctx);

    // Only the owner scope reaches a row: a client never touches system or
    // Agency origins, and the Agency never touches a client's.
    const item = await this.contactSourcesRepo.findOne({
      where: {
        id,
        tenantId: ctx.tenantId,
        workspaceId,
        agencyClientId: clientId ?? IsNull(),
      },
    });

    if (!item) {
      throw new NotFoundException('Contact source not found.');
    }

    return item;
  }

  async updateContactSource(
    ctx: RequestContext,
    id: string,
    dto: UpdateAgencyContactSourceDto,
  ) {
    const item = await this.findOwnContactSource(ctx, id);

    if (item.isProtected) {
      throw new BadRequestException(
        'This contact source is protected and cannot be edited.',
      );
    }

    if (dto.name !== undefined) item.name = dto.name.trim();
    if (dto.code !== undefined) {
      const code = this.normalizeCode(dto.code);
      if (code !== item.code) {
        const visible = await this.findVisibleContactSources(ctx);
        if (
          visible.some(
            (other) =>
              other.id !== item.id &&
              other.code.toLowerCase() === code.toLowerCase(),
          )
        )
          throw new ConflictException('Contact source already exists.');
      }
      item.code = code;
    }

    try {
      return await this.contactSourcesRepo.save(item);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException('Contact source already exists.');
      throw error;
    }
  }

  async deleteContactSource(ctx: RequestContext, id: string) {
    const item = await this.findOwnContactSource(ctx, id);

    if (item.isProtected) {
      throw new BadRequestException(
        'This contact source is protected and cannot be deleted.',
      );
    }

    await this.contactSourcesRepo.delete({ id: item.id });

    return { deleted: true };
  }

  private async ensureValidContactSource(ctx: RequestContext, code: string) {
    await this.ensureDefaultContactSources(ctx);

    const exists = await this.contactSourcesRepo.findOne({
      where: this.visibleContactSourcesWhere(ctx).map((where) => ({
        ...where,
        code,
      })),
    });

    if (!exists) {
      throw new BadRequestException(`Unknown contact source: ${code}`);
    }
  }

  async getDefaults(ctx: RequestContext) {
    await this.ensureDefaultIdentificationTypes(ctx);
    await this.ensureDefaultContactSources(ctx);

    const workspaceId = this.requireWorkspaceId(ctx);

    const [identificationTypes, contactSources, tags, segments, banks] =
      await Promise.all([
        this.identificationTypesRepo.find({
          where: { tenantId: ctx.tenantId, workspaceId },
          order: { position: 'ASC', name: 'ASC' },
        }),
        this.findVisibleContactSources(ctx),
        this.listTags(ctx),
        this.segmentsRepo.find({
          where: { tenantId: ctx.tenantId, workspaceId },
          order: { name: 'ASC' },
        }),
        this.banksRepo.find({
          where: { tenantId: ctx.tenantId, workspaceId },
          order: { name: 'ASC' },
        }),
      ]);

    return {
      identificationTypes,
      contactSources,
      tags,
      segments,
      banks,
      billingChannels: ['email', 'sms', 'whatsapp'],
      currencies: ['BRL', 'ARS', 'USD'],
      languages: ['pt-BR', 'en', 'es'],
      tagColors: [
        '#2563EB',
        '#7C3AED',
        '#16A34A',
        '#F59E0B',
        '#EA580C',
        '#DC2626',
        '#DB2777',
        '#64748B',
        '#0F172A',
        '#FFFFFF',
        '#06B6D4',
        '#84CC16',
        '#4F46E5',
        '#92400E',
        '',
      ],
    };
  }

  private async findContactOrFail(
    ctx: RequestContext,
    contactId: string,
    manager?: EntityManager,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await assertLeadFlowContactCompany(
      manager ?? this.dataSource.manager,
      ctx,
      contactId,
    );

    const contact = await (
      manager?.getRepository(ContactEntity) ?? this.contactsRepo
    ).findOne({
      where: {
        id: contactId,
        tenantId: ctx.tenantId,
        workspaceId,
      },
    });

    if (!contact) {
      throw new NotFoundException('Contact not found.');
    }

    return contact;
  }

  private async ensureContactExists(ctx: RequestContext, contactId: string) {
    await this.findContactOrFail(ctx, contactId);
  }

  private async assertPersonCompanyPair(
    ctx: RequestContext,
    personContactId: string,
    companyContactId: string,
    manager?: EntityManager,
  ) {
    if (personContactId === companyContactId) {
      throw new BadRequestException('A contact cannot be its own company.');
    }

    const [person, company] = await Promise.all([
      this.findContactOrFail(ctx, personContactId, manager),
      this.findContactOrFail(ctx, companyContactId, manager),
    ]);
    if (person.type !== 'person') {
      throw new BadRequestException(
        'The person side of a company relationship must be a person contact.',
      );
    }
    if (company.type !== 'organization') {
      throw new BadRequestException(
        'The company side of a company relationship must be an organization contact.',
      );
    }

    return { person, company };
  }

  private normalizeLimit(value?: string) {
    const parsed = Number(value ?? 50);
    if (!Number.isFinite(parsed)) return 50;
    return Math.min(Math.max(parsed, 1), 100);
  }

  private normalizeOffset(value?: string) {
    const parsed = Number(value ?? 0);
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(parsed, 0);
  }

  private async ensureLeadFlowSystemList(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);

    // Names are unique per parent now, so only the root list is the system one.
    const existing = await this.listsRepo.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        name: 'LeadFlow',
        parentListId: IsNull(),
      },
    });

    if (existing) {
      let changed = false;

      if (!existing.isSystem) {
        existing.isSystem = true;
        changed = true;
      }

      if (!existing.isProtected) {
        existing.isProtected = true;
        changed = true;
      }

      if (existing.sourceProduct !== 'leadflow') {
        existing.sourceProduct = 'leadflow';
        changed = true;
      }

      if (existing.sourceContext !== 'shared_contacts') {
        existing.sourceContext = 'shared_contacts';
        changed = true;
      }

      if (existing.visibility !== 'workspace') {
        existing.visibility = 'workspace';
        changed = true;
      }

      if (existing.parentListId !== null) {
        existing.parentListId = null;
        changed = true;
      }

      return changed ? this.listsRepo.save(existing) : existing;
    }

    const leadFlowList = this.listsRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      name: 'LeadFlow',
      description:
        'Lista protegida para contatos compartilhados ou espelhados do Lyra LeadFlow.',
      color: '#2563EB',
      parentListId: null,
      visibility: 'workspace',
      isSystem: true,
      isProtected: true,
      sourceProduct: 'leadflow',
      sourceContext: 'shared_contacts',
      createdByUserId: ctx.userId ?? null,
    });

    try {
      return await this.listsRepo.save(leadFlowList);
    } catch (error) {
      const raced = await this.listsRepo.findOne({
        where: {
          tenantId: ctx.tenantId,
          workspaceId,
          name: 'LeadFlow',
          parentListId: IsNull(),
        },
      });
      if (raced) return raced;
      throw error;
    }
  }

  // Per-client sublist under the "LeadFlow" system list, so each client's
  // contacts stay separated. Idempotent, keyed by sourceContext=client:<id>.
  private async ensureLeadFlowClientList(
    ctx: RequestContext,
    clientId: string,
    clientName?: string | null,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const parent = await this.ensureLeadFlowSystemList(ctx);
    if (ctx.role === CLIENT_AREA_ACTOR_ROLE) leadFlowContactCompany(ctx);
    const company = ctx.managedContext?.companyContextId
      ? leadFlowContactCompany(ctx)
      : null;
    const sourceContext = company
      ? `company:${company.companyContextId}`
      : `client:${clientId}`;

    const existing = await this.listsRepo.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        parentListId: parent.id,
        sourceContext,
      },
    });

    if (existing) {
      return existing;
    }

    const baseName = (
      company
        ? ctx.managedContext?.companyName?.trim() ||
          `Empresa ${company.companyContextId.slice(0, 8)}`
        : clientName?.trim() || `Cliente ${clientId.slice(0, 8)}`
    ).slice(0, 120);

    const buildList = (name: string) =>
      this.listsRepo.create({
        tenantId: ctx.tenantId,
        workspaceId,
        name,
        description: company
          ? 'Contatos do LeadFlow desta empresa.'
          : 'Contatos do LeadFlow deste cliente.',
        color: '#2563EB',
        parentListId: parent.id,
        visibility: 'workspace',
        isSystem: true,
        isProtected: true,
        sourceProduct: 'leadflow',
        sourceContext,
        createdByUserId: ctx.userId ?? null,
      });

    try {
      return await this.listsRepo.save(buildList(baseName));
    } catch (error) {
      // A concurrent creator may have committed the same company list.
      const raced = await this.listsRepo.findOne({
        where: {
          tenantId: ctx.tenantId,
          workspaceId,
          parentListId: parent.id,
          sourceContext,
        },
      });
      if (raced) return raced;
      if (
        !(error instanceof QueryFailedError) ||
        (error.driverError as { code?: string }).code !== '23505'
      )
        throw error;
      // The (workspace, name) uniqueness may collide with another list; fall
      // back to a name suffixed with the client id.
      const suffix = ` (${company?.companyContextId ?? clientId})`;
      const suffixed = `${baseName.slice(0, 120 - suffix.length)}${suffix}`;
      try {
        return await this.listsRepo.save(buildList(suffixed));
      } catch (fallbackError) {
        const racedFallback = await this.listsRepo.findOne({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            parentListId: parent.id,
            sourceContext,
          },
        });
        if (racedFallback) return racedFallback;
        throw fallbackError;
      }
    }
  }

  async getLeadFlowClientList(ctx: RequestContext) {
    // Legacy Agency-only caller may still select a client-wide list. New company routes require the company before calling this method.
    const managedContext = ctx.managedContext;

    if (managedContext?.productKey === 'leadflow' && managedContext.clientId) {
      return this.ensureLeadFlowClientList(
        ctx,
        managedContext.clientId,
        managedContext.clientName,
      );
    }

    return this.ensureLeadFlowSystemList(ctx);
  }

  // ---- LeadFlow company folders (2026-12-18) ----
  // The client's own list is its "main" folder: it can create folders inside
  // it, never outside. "Forms" and the per-form lists are protected.

  private companyListScope(ctx: RequestContext) {
    const company = leadFlowContactCompany(ctx);
    if (!company) throw new BadRequestException('Company context is required.');
    return company;
  }

  private async findCompanyListOrFail(
    scope: { tenantId: string; workspaceId: string; companyContextId: string },
    listId: string,
  ) {
    const list = await this.listsRepo.findOne({
      where: {
        id: listId,
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
      },
    });
    // A list of another company is indistinguishable from a missing one.
    if (!list || !belongsToCompany(list, scope.companyContextId))
      throw new NotFoundException('Lista não encontrada.');
    return list;
  }

  private async requireCompanyFolder(
    scope: { tenantId: string; workspaceId: string; companyContextId: string },
    listId: string,
  ) {
    const list = await this.findCompanyListOrFail(scope, listId);
    if (list.sourceContext !== companyFolderContext(scope.companyContextId))
      throw new BadRequestException(
        'Esta lista é protegida e não pode ser alterada.',
      );
    return list;
  }

  private async saveCompanyList(list: ContactListEntity) {
    try {
      return await this.listsRepo.save(list);
    } catch (error) {
      if (isUniqueViolation(error))
        throw new ConflictException(
          'Já existe uma pasta com este nome neste nível.',
        );
      throw error;
    }
  }

  /** Root + Forms + one list per form (created on first read) + free folders. */
  async listLeadFlowCompanyLists(ctx: RequestContext) {
    const scope = this.companyListScope(ctx);
    const manager = this.listsRepo.manager;
    await syncCompanyListTree(manager, scope, {
      name: ctx.managedContext?.companyName,
      createdByUserId: ctx.userId ?? null,
    });
    return loadCompanyLists(manager, scope);
  }

  async createLeadFlowCompanyList(
    ctx: RequestContext,
    dto: CreateContactListDto,
  ) {
    const scope = this.companyListScope(ctx);
    const root = await ensureCompanyRootList(this.listsRepo.manager, scope, {
      name: ctx.managedContext?.companyName,
      createdByUserId: ctx.userId ?? null,
    });
    const parent = dto.parentListId
      ? await this.findCompanyListOrFail(scope, dto.parentListId)
      : root;
    if (!canHoldCompanyFolders(parent, scope.companyContextId))
      throw new BadRequestException(
        'Novas pastas só podem ser criadas dentro da pasta da empresa ou de pastas próprias.',
      );
    return this.saveCompanyList(
      this.listsRepo.create({
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        name: dto.name.trim(),
        description: dto.description?.trim() || null,
        color: dto.color ?? '#2563EB',
        parentListId: parent.id,
        visibility: 'workspace',
        isSystem: false,
        isProtected: false,
        sourceProduct: 'leadflow',
        sourceContext: companyFolderContext(scope.companyContextId),
        createdByUserId: ctx.userId ?? null,
      }),
    );
  }

  async patchLeadFlowCompanyList(
    ctx: RequestContext,
    listId: string,
    dto: PatchContactListDto,
  ) {
    const scope = this.companyListScope(ctx);
    const list = await this.requireCompanyFolder(scope, listId);
    if (dto.name !== undefined) list.name = dto.name.trim();
    if (dto.description !== undefined)
      list.description = dto.description?.trim() || null;
    if (dto.color !== undefined) list.color = dto.color;
    if (dto.parentListId !== undefined) {
      const all = await loadCompanyLists(this.listsRepo.manager, scope);
      const byId = new Map(all.map((item) => [item.id, item]));
      const parent = dto.parentListId
        ? await this.findCompanyListOrFail(scope, dto.parentListId)
        : all.find(
            (item) =>
              item.sourceContext === `company:${scope.companyContextId}`,
          );
      if (!parent || !canHoldCompanyFolders(parent, scope.companyContextId))
        throw new BadRequestException(
          'Pastas só podem ficar dentro da pasta da empresa ou de pastas próprias.',
        );
      // A folder cannot move into itself or into one of its own subfolders.
      for (
        let node: ContactListEntity | undefined = parent;
        node;
        node = node.parentListId ? byId.get(node.parentListId) : undefined
      )
        if (node.id === list.id)
          throw new BadRequestException(
            'Uma pasta não pode ser movida para dentro dela mesma.',
          );
      list.parentListId = parent.id;
    }
    return this.saveCompanyList(list);
  }

  async deleteLeadFlowCompanyList(
    ctx: RequestContext,
    listId: string,
    options: DeleteListOptions = {},
  ) {
    const scope = this.companyListScope(ctx);
    const list = await this.requireCompanyFolder(scope, listId);
    const target =
      options.contactAction === 'move'
        ? options.targetListId
          ? await this.findCompanyListOrFail(scope, options.targetListId)
          : null
        : null;
    if (options.contactAction === 'move') {
      if (!target) throw new BadRequestException('Target list is required.');
      if (
        target.id === list.id ||
        !canHoldCompanyFolders(target, scope.companyContextId)
      )
        throw new BadRequestException('Target list must be different.');
    }
    await this.listsRepo.manager.transaction(async (manager) => {
      const members = manager.getRepository(ContactListMemberEntity);
      const where = {
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
      };
      if (target) {
        const rows = await members.find({
          where: { ...where, listId: list.id },
        });
        for (const row of rows) {
          const exists = await members.findOne({
            where: { ...where, listId: target.id, contactId: row.contactId },
          });
          if (!exists)
            await members.save(
              members.create({
                ...where,
                listId: target.id,
                contactId: row.contactId,
                addedByUserId: ctx.userId ?? null,
              }),
            );
        }
      }
      await members.delete({ ...where, listId: list.id });
      // Subfolders go up one level instead of leaving the company tree.
      await manager
        .getRepository(ContactListEntity)
        .update(
          { ...where, parentListId: list.id },
          { parentListId: list.parentListId },
        );
      await manager
        .getRepository(ContactListEntity)
        .delete({ ...where, id: list.id });
    });
    return { deleted: true };
  }

  async addLeadFlowCompanyListMember(
    ctx: RequestContext,
    listId: string,
    contactId: string,
  ) {
    const scope = this.companyListScope(ctx);
    const list = await this.findCompanyListOrFail(scope, listId);
    // Forms lists are filled by the forms, never by hand.
    if (!canHoldCompanyFolders(list, scope.companyContextId))
      throw new BadRequestException('Esta lista é preenchida automaticamente.');
    await assertLeadFlowContactCompany(this.listsRepo.manager, ctx, contactId);
    await this.ensureListMembership(ctx, list.id, contactId);
    return { added: true };
  }

  async removeLeadFlowCompanyListMember(
    ctx: RequestContext,
    listId: string,
    contactId: string,
  ) {
    const scope = this.companyListScope(ctx);
    const list = await this.requireCompanyFolder(scope, listId);
    await assertLeadFlowContactCompany(this.listsRepo.manager, ctx, contactId);
    await this.listMembersRepo.delete({
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      listId: list.id,
      contactId,
    });
    return { deleted: true };
  }

  private async ensureListMembership(
    ctx: RequestContext,
    listId: string,
    contactId: string,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const existing = await this.listMembersRepo.findOne({
      where: { tenantId: ctx.tenantId, workspaceId, listId, contactId },
    });

    if (existing) {
      return existing;
    }

    return this.listMembersRepo.save(
      this.listMembersRepo.create({
        tenantId: ctx.tenantId,
        workspaceId,
        listId,
        contactId,
      }),
    );
  }

  async createLeadFlowContact(
    ctx: RequestContext,
    dto: CreateLeadFlowContactDto,
    /**
     * Internal callers only: a stable id makes a retry complete the contact
     * left half written instead of creating another one.
     */
    options: { id?: string } = {},
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const stored = options.id
      ? await this.contactsRepo.findOne({
          where: { id: options.id, tenantId: ctx.tenantId, workspaceId },
        })
      : null;

    const company = ctx.managedContext?.companyContextId
      ? leadFlowContactCompany(ctx)
      : null;
    if (ctx.role === CLIENT_AREA_ACTOR_ROLE && !company)
      throw new NotFoundException('Contact not found.');
    // Old Agency-only endpoint creates unclassified legacy contacts. The exposed company endpoint
    // requires the company and never takes this branch; no client token enters the legacy route.
    if (!company && ctx.managedContext?.productKey === 'leadflow')
      ctx = { ...ctx, managedContext: undefined };
    if (company && dto.clientId && dto.clientId !== company.agencyClientId)
      throw new NotFoundException('Contact not found.');
    if (company) dto = { ...dto, clientId: company.agencyClientId };

    const source = this.optionalString(dto.source) ?? 'manual';
    if (source !== 'manual') await this.ensureValidContactSource(ctx, source);

    const candidate = this.contactsRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      type: dto.type,
      displayName: dto.displayName.trim(),
      documentType: this.optionalString(dto.documentType),
      documentNumber: this.optionalString(dto.documentNumber),
      source,
      businessMode: 'agency_service',
      lifecycleStage: 'lead',
      lifecycleStages: ['lead'],
      status: 'active',
      ownerUserId: ctx.userId ?? null,
      createdByUserId: ctx.userId ?? null,
    });
    if (options.id) candidate.id = options.id;
    const contact =
      stored ??
      (company
        ? await this.dataSource.transaction(async (manager) => {
            const saved = await manager
              .getRepository(ContactEntity)
              .save(candidate);
            await manager
              .getRepository(LeadFlowContactCompanyEntity)
              .save({ ...company, contactId: saved.id, scopeKind: 'company' });
            return saved;
          })
        : await this.contactsRepo.save(candidate));

    const methods: Array<Partial<ContactMethodEntity>> = [];
    if (dto.email?.trim()) {
      methods.push({ type: 'email', value: dto.email.trim(), isPrimary: true });
    }
    if (dto.phone?.trim()) {
      methods.push({
        type: 'phone',
        value: dto.phone.trim(),
        label: this.optionalString(dto.phoneLabel),
        isPrimary: true,
      });
    }
    if (dto.instagramUsername?.trim()) {
      const username = dto.instagramUsername.trim().replace(/^@/, '');
      methods.push({
        type: 'instagram',
        value: username,
        label: 'Instagram',
        isPrimary: !dto.email?.trim() && !dto.phone?.trim(),
      });
    }
    if (dto.facebookProfile?.trim()) {
      methods.push({
        type: 'facebook',
        value: dto.facebookProfile.trim(),
        label: 'Facebook',
      });
    }
    if (dto.tiktokUsername?.trim()) {
      methods.push({
        type: 'tiktok',
        value: dto.tiktokUsername.trim().replace(/^@/, ''),
        label: 'TikTok',
      });
    }
    if (dto.website?.trim()) {
      methods.push({ type: 'website', value: dto.website.trim() });
    }

    for (const method of methods) {
      const written =
        stored &&
        (await this.methodsRepo.findOne({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            contactId: contact.id,
            type: method.type,
          },
        }));
      if (written) continue;
      await this.methodsRepo.save(
        this.methodsRepo.create({
          tenantId: ctx.tenantId,
          workspaceId,
          contactId: contact.id,
          ...method,
        }),
      );
    }

    const address = dto.address;
    const hasAddress =
      address &&
      Object.values(address).some(
        (value) => typeof value === 'string' && value.trim(),
      );

    if (hasAddress && address) {
      await this.addressesRepo.save(
        this.addressesRepo.create({
          tenantId: ctx.tenantId,
          workspaceId,
          contactId: contact.id,
          type: 'main',
          street: this.optionalString(address.street ?? undefined),
          number: this.optionalString(address.number ?? undefined),
          complement: this.optionalString(address.complement ?? undefined),
          district: this.optionalString(address.district ?? undefined),
          city: this.optionalString(address.city ?? undefined),
          state: this.optionalString(address.state ?? undefined),
          postalCode: this.optionalString(address.postalCode ?? undefined),
          country: this.optionalString(address.country ?? undefined),
        }),
      );
    }

    const parent = await this.ensureLeadFlowSystemList(ctx);
    await this.ensureListMembership(ctx, parent.id, contact.id);

    if (dto.clientId) {
      const clientList = await this.ensureLeadFlowClientList(
        ctx,
        dto.clientId,
        dto.clientName,
      );
      await this.ensureListMembership(ctx, clientList.id, contact.id);
    }

    return this.getContactDetail(ctx, contact.id);
  }

  async createContact(ctx: RequestContext, dto: CreateContactDto) {
    const workspaceId = this.requireWorkspaceId(ctx);

    if (dto.companyContactId) {
      if (dto.type !== 'person') {
        throw new BadRequestException(
          'Only a person contact can be linked to a company.',
        );
      }
      const company = await this.findContactOrFail(ctx, dto.companyContactId);
      if (company.type !== 'organization') {
        throw new BadRequestException(
          'Company relationships require an organization contact.',
        );
      }
    }

    const source = dto.source ?? 'manual';
    await this.ensureValidContactSource(ctx, source);

    const lifecycleStages =
      dto.lifecycleStages && dto.lifecycleStages.length > 0
        ? dto.lifecycleStages
        : [dto.lifecycleStage ?? 'lead'];

    const contact = this.contactsRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      type: dto.type,
      displayName: dto.displayName.trim(),
      firstName: this.optionalString(dto.firstName),
      lastName: this.optionalString(dto.lastName),
      legalName: this.optionalString(dto.legalName),
      documentType: this.optionalString(dto.documentType),
      documentNumber: this.optionalString(dto.documentNumber),
      jobTitle: this.optionalString(dto.jobTitle),
      companyContactId: dto.companyContactId ?? null,
      source,
      businessMode: dto.businessMode ?? 'agency_service',
      lifecycleStage: lifecycleStages[0],
      lifecycleStages,
      status: dto.status ?? 'active',
      ownerUserId: dto.ownerUserId ?? ctx.userId ?? null,
      createdByUserId: ctx.userId ?? null,
      notes: this.optionalString(dto.notes),
    });

    const saved = await this.contactsRepo.save(contact);

    if (dto.companyContactId) {
      await this.companyLinksRepo.save(
        this.companyLinksRepo.create({
          tenantId: ctx.tenantId,
          workspaceId,
          personContactId: saved.id,
          companyContactId: dto.companyContactId,
          role: null,
          isPrimary: true,
          status: 'active',
        }),
      );
    }

    return saved;
  }

  async getContact(ctx: RequestContext, contactId: string) {
    return this.findContactOrFail(ctx, contactId);
  }

  async getContactDetail(ctx: RequestContext, contactId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const contact = await this.findContactOrFail(ctx, contactId);

    const [
      profile,
      methods,
      addresses,
      bankAccounts,
      tagAssignments,
      companyLinksAsCompany,
      companyLinksAsPerson,
    ] = await Promise.all([
      this.profilesRepo.findOne({
        where: { tenantId: ctx.tenantId, workspaceId, contactId },
      }),
      this.methodsRepo.find({
        where: { tenantId: ctx.tenantId, workspaceId, contactId },
        order: { isPrimary: 'DESC', createdAt: 'ASC' },
      }),
      this.addressesRepo.find({
        where: { tenantId: ctx.tenantId, workspaceId, contactId },
        order: { createdAt: 'ASC' },
      }),
      this.bankAccountsRepo.find({
        where: { tenantId: ctx.tenantId, workspaceId, contactId },
        order: { createdAt: 'ASC' },
      }),
      this.tagAssignmentsRepo.find({
        where: { tenantId: ctx.tenantId, workspaceId, contactId },
      }),
      // Unlinking is a soft state change (status inactive), so the drawer must
      // only see active links — otherwise an unlinked company keeps showing
      // and every retry of the removal answers 404.
      this.companyLinksRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId,
          companyContactId: contactId,
          status: 'active',
        },
        order: { createdAt: 'ASC' },
      }),
      this.companyLinksRepo.find({
        where: {
          tenantId: ctx.tenantId,
          workspaceId,
          personContactId: contactId,
          status: 'active',
        },
        order: { createdAt: 'ASC' },
      }),
    ]);

    const relatedContactIds = companyLinksAsCompany.map(
      (link) => link.personContactId,
    );

    const relatedContacts =
      relatedContactIds.length > 0
        ? await this.contactsRepo.find({
            where: {
              tenantId: ctx.tenantId,
              workspaceId,
              id: In(relatedContactIds),
            },
            order: { displayName: 'ASC' },
          })
        : [];

    const relatedCompanyIds = companyLinksAsPerson.map(
      (link) => link.companyContactId,
    );

    const relatedCompanies =
      relatedCompanyIds.length > 0
        ? await this.contactsRepo.find({
            where: {
              tenantId: ctx.tenantId,
              workspaceId,
              id: In(relatedCompanyIds),
            },
            order: { displayName: 'ASC' },
          })
        : [];

    const tagIds = tagAssignments.map((assignment) => assignment.tagId);

    const tags =
      tagIds.length > 0
        ? await this.tagsRepo.find({
            where: {
              tenantId: ctx.tenantId,
              workspaceId,
              id: In(tagIds),
            },
            order: { name: 'ASC' },
          })
        : [];

    const bankIds = bankAccounts
      .map((account) => account.bankId)
      .filter((bankId): bankId is string => Boolean(bankId));

    const banks =
      bankIds.length > 0
        ? await this.banksRepo.find({
            where: {
              tenantId: ctx.tenantId,
              workspaceId,
              id: In(bankIds),
            },
          })
        : [];

    return {
      contact,
      profile,
      methods,
      addresses,
      tags,
      bankAccounts,
      banks,
      relatedContacts,
      relatedCompanies,
    };
  }

  async updateContactProfile(
    ctx: RequestContext,
    contactId: string,
    dto: UpdateAgencyContactProfileDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    let profile = await this.profilesRepo.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        contactId,
      },
    });

    if (!profile) {
      profile = this.profilesRepo.create({
        tenantId: ctx.tenantId,
        workspaceId,
        contactId,
        avatarObjectKey: null,
        avatarUrl: null,
        language: null,
        billingChannel: null,
      });
    }

    if (dto.avatarObjectKey !== undefined) {
      profile.avatarObjectKey = this.nullableString(dto.avatarObjectKey);
    }

    if (dto.avatarUrl !== undefined) {
      profile.avatarUrl = this.nullableString(dto.avatarUrl);
    }

    if (dto.language !== undefined) {
      profile.language = this.nullableString(dto.language);
    }

    if (dto.billingChannel !== undefined) {
      profile.billingChannel = dto.billingChannel ?? null;
    }

    return this.profilesRepo.save(profile);
  }

  async uploadContactAvatar(
    ctx: RequestContext,
    contactId: string,
    file: Express.Multer.File,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    const stored = await this.filesService.uploadImageAsset({
      file,
      path: `agency/tenants/${ctx.tenantId}/workspaces/${workspaceId}/contacts/${contactId}/avatar-${Date.now()}.webp`,
      maxDimension: 512,
    });

    return this.updateContactProfile(ctx, contactId, {
      avatarObjectKey: stored.path,
      avatarUrl: stored.url,
    });
  }

  async patchContact(
    ctx: RequestContext,
    contactId: string,
    dto: PatchContactDto,
  ) {
    const contact = await this.findContactOrFail(ctx, contactId);
    const previousCompanyContactId = contact.companyContactId;

    if (dto.companyContactId !== undefined && dto.companyContactId !== null) {
      if ((dto.type ?? contact.type) !== 'person') {
        throw new BadRequestException(
          'Only a person contact can be linked to a company.',
        );
      }
      await this.assertPersonCompanyPair(ctx, contactId, dto.companyContactId);
      contact.companyContactId = dto.companyContactId;
    }

    if (dto.companyContactId === null) {
      contact.companyContactId = null;
    }

    if (dto.type !== undefined) contact.type = dto.type;
    if (dto.displayName !== undefined) {
      contact.displayName = dto.displayName.trim();
    }
    if (dto.firstName !== undefined) {
      contact.firstName = this.nullableString(dto.firstName);
    }
    if (dto.lastName !== undefined) {
      contact.lastName = this.nullableString(dto.lastName);
    }
    if (dto.legalName !== undefined) {
      contact.legalName = this.nullableString(dto.legalName);
    }
    if (dto.documentType !== undefined) {
      contact.documentType = this.nullableString(dto.documentType);
    }
    if (dto.documentNumber !== undefined) {
      contact.documentNumber = this.nullableString(dto.documentNumber);
    }
    if (dto.jobTitle !== undefined) {
      contact.jobTitle = this.nullableString(dto.jobTitle);
    }
    if (dto.source !== undefined) {
      // An unchanged origin stays valid even when it belongs to another scope.
      if (dto.source !== contact.source)
        await this.ensureValidContactSource(ctx, dto.source);
      contact.source = dto.source;
    }
    if (dto.businessMode !== undefined) contact.businessMode = dto.businessMode;
    if (dto.lifecycleStages !== undefined) {
      const stages =
        dto.lifecycleStages.length > 0
          ? dto.lifecycleStages
          : ['lead' as const];
      contact.lifecycleStages = stages;
      contact.lifecycleStage = stages[0];
    } else if (dto.lifecycleStage !== undefined) {
      contact.lifecycleStage = dto.lifecycleStage;
      contact.lifecycleStages = [dto.lifecycleStage];
    }
    if (dto.status !== undefined) contact.status = dto.status;
    if (dto.ownerUserId !== undefined) contact.ownerUserId = dto.ownerUserId;
    if (dto.notes !== undefined) {
      contact.notes = this.nullableString(dto.notes);
    }

    const saved = await this.contactsRepo.save(contact);

    if (
      dto.companyContactId !== undefined &&
      dto.companyContactId !== previousCompanyContactId
    ) {
      if (previousCompanyContactId) {
        await this.removeCompanyLink(ctx, contactId, previousCompanyContactId);
      }
      if (dto.companyContactId) {
        const existing = await this.companyLinksRepo.findOne({
          where: {
            tenantId: ctx.tenantId,
            workspaceId: this.requireWorkspaceId(ctx),
            personContactId: contactId,
            companyContactId: dto.companyContactId,
          },
        });
        if (existing) {
          await this.patchCompanyLink(ctx, contactId, dto.companyContactId, {
            isPrimary: true,
            status: 'active',
          });
        } else {
          await this.addCompanyLink(ctx, contactId, dto.companyContactId, {
            isPrimary: true,
          });
        }
      }
    }

    return saved;
  }

  async deleteContact(ctx: RequestContext, contactId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);
    return this.dataSource.transaction(async (manager) => {
      await assertLeadFlowContactCompany(manager, ctx, contactId);
      const contacts = manager.getRepository(ContactEntity);
      const contact = await contacts.findOne({
        where: { id: contactId, tenantId: ctx.tenantId, workspaceId },
        lock: { mode: 'pessimistic_write' },
      });
      if (!contact) throw new NotFoundException('Contact not found.');
      if (contact.status === 'archived') return contact;

      contact.status = 'archived';
      const saved = await contacts.save(contact);
      await this.recordContactLifecycleEvent(
        manager,
        ctx,
        saved.id,
        'archived',
      );
      return saved;
    });
  }

  async permanentlyDeleteContact(ctx: RequestContext, contactId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);
    try {
      return await this.dataSource.transaction(async (manager) => {
        await assertLeadFlowContactCompany(manager, ctx, contactId);
        const contacts = manager.getRepository(ContactEntity);
        const contact = await contacts.findOne({
          where: { id: contactId, tenantId: ctx.tenantId, workspaceId },
          lock: { mode: 'pessimistic_write' },
        });
        if (!contact) throw new NotFoundException('Contact not found.');

        await this.detachLeadFlowContactReferences(manager, ctx, contact.id);
        const references = await this.findRetainedContactReferences(
          manager,
          ctx,
          contact.id,
        );
        if (references.length > 0) {
          throw new ConflictException(
            `O contato possui ${this.describeRetainedReferences(references)}. Arquive-o para preservar o histórico.`,
          );
        }

        await contacts.update(
          { tenantId: ctx.tenantId, workspaceId, companyContactId: contact.id },
          { companyContactId: null },
        );
        await this.recordContactLifecycleEvent(
          manager,
          ctx,
          contact.id,
          'permanently_deleted',
        );
        const result = await contacts.delete({
          id: contact.id,
          tenantId: ctx.tenantId,
          workspaceId,
        });
        if (result.affected !== 1) {
          throw new ConflictException(
            'Contact deletion did not affect exactly one canonical record.',
          );
        }
        const stillExists = await contacts.existsBy({
          id: contact.id,
          tenantId: ctx.tenantId,
          workspaceId,
        });
        if (stillExists) {
          throw new ConflictException(
            'Contact remained visible after the deletion transaction.',
          );
        }
        return { deleted: true as const };
      });
    } catch (error) {
      if (
        error instanceof QueryFailedError &&
        (error.driverError as { code?: string } | undefined)?.code === '23503'
      ) {
        throw new ConflictException(
          'Contact has retained commercial history. Archive it instead.',
        );
      }
      throw error;
    }
  }

  /**
   * LeadFlow records (conversations, opportunities, appointments, CSAT, form
   * submissions) survive
   * the contact: they lose the link and go back to "no contact", offering
   * "add contact" again. The opportunity's contact snapshot is cleared with
   * it, since it is a copy of the deleted person's data. Commercial,
   * contractual and financial history still blocks the deletion.
   */
  private async detachLeadFlowContactReferences(
    manager: import('typeorm').EntityManager,
    ctx: RequestContext,
    contactId: string,
  ) {
    const params = [contactId, ctx.tenantId, this.requireWorkspaceId(ctx)];
    const scope = 'contact_id = $1 AND tenant_id = $2 AND workspace_id = $3';

    await manager.query(
      `UPDATE crm_opportunities
          SET contact_id = NULL, contact_name = NULL, contact_email = NULL,
              contact_phone = NULL, row_version = row_version + 1,
              updated_at = now()
        WHERE ${scope}`,
      params,
    );
    for (const table of [
      'inbox_conversations',
      'leadflow_csat_responses',
      'scheduled_items',
      'scheduled_item_participants',
      // The received lead stays on record (and keeps the Meta/Google import
      // from creating it again); only the link to the person goes.
      'form_submissions',
    ]) {
      await manager.query(
        `UPDATE ${table} SET contact_id = NULL, updated_at = now() WHERE ${scope}`,
        params,
      );
    }
    for (const table of ['inbox_conversation_participants', 'inbox_messages']) {
      await manager.query(
        `UPDATE ${table} SET contact_id = NULL WHERE ${scope}`,
        params,
      );
    }
  }

  private async findRetainedContactReferences(
    manager: import('typeorm').EntityManager,
    ctx: RequestContext,
    contactId: string,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const ownedTables = new Set([
      'contacts',
      'contact_methods',
      'contact_addresses',
      'contact_list_members',
      'contact_tag_assignments',
      'contact_custom_field_values',
      'agency_contact_profiles',
      'agency_contact_bank_accounts',
      'contact_company_links',
      'leadflow_contact_companies',
      // Channel identity (CASCADE): the next inbound message starts unlinked.
      'inbox_channel_contact_identities',
    ]);
    const columns = await manager.query<
      Array<{ table_name: string; columns: string[] }>
    >(
      `SELECT table_name,
              json_agg(column_name ORDER BY column_name) AS columns
         FROM information_schema.columns
        WHERE table_schema = current_schema()
          AND column_name IN ('contact_id', 'company_contact_id', 'tenant_id', 'workspace_id')
        GROUP BY table_name`,
    );
    const retained: string[] = [];

    for (const table of columns) {
      if (ownedTables.has(table.table_name)) continue;
      const referenceColumns = table.columns.filter(
        (column) => column === 'contact_id' || column === 'company_contact_id',
      );
      if (referenceColumns.length === 0) continue;
      const quotedTable = `"${table.table_name.replaceAll('"', '""')}"`;
      const referencePredicate = referenceColumns
        .map((column) => `"${column}" = $1`)
        .join(' OR ');
      const params: string[] = [contactId];
      const scopePredicates: string[] = [];
      if (table.columns.includes('tenant_id')) {
        params.push(ctx.tenantId);
        scopePredicates.push(`"tenant_id" = $${params.length}`);
      }
      if (table.columns.includes('workspace_id')) {
        params.push(workspaceId);
        scopePredicates.push(`"workspace_id" = $${params.length}`);
      }
      const rows = await manager.query<unknown[]>(
        `SELECT 1 FROM ${quotedTable}
          WHERE (${referencePredicate})
            ${scopePredicates.length ? `AND ${scopePredicates.join(' AND ')}` : ''}
          LIMIT 1`,
        params,
      );
      if (rows.length > 0) retained.push(table.table_name);
    }
    return retained.sort();
  }

  private async recordContactLifecycleEvent(
    manager: import('typeorm').EntityManager,
    ctx: RequestContext,
    contactId: string,
    outcome: 'archived' | 'permanently_deleted',
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    await manager.query(
      `INSERT INTO platform_permission_audit_events
        (tenant_id, workspace_id, actor_user_id, action, resource_type,
         resource_id, risk_level, metadata)
       VALUES ($1, $2, $3, $4, 'contact', $5, 'high', $6::jsonb)`,
      [
        ctx.tenantId,
        workspaceId,
        ctx.userId ?? null,
        `contact.${outcome}`,
        contactId,
        JSON.stringify({ outcome }),
      ],
    );
    await manager.query(
      `INSERT INTO inbox_domain_outbox
        (tenant_id, workspace_id, aggregate_type, aggregate_id, event_name,
         idempotency_key, payload)
       VALUES ($1, $2, 'contact', $3, $4, $5, $6::jsonb)`,
      [
        ctx.tenantId,
        workspaceId,
        contactId,
        `agency.contacts.contact.${outcome}`,
        `contact:${contactId}:${outcome}:${Date.now()}`,
        JSON.stringify({ contactId, outcome }),
      ],
    );
  }

  private describeRetainedReferences(tables: string[]) {
    const labels = new Set<string>();
    for (const table of tables) {
      if (table.startsWith('inbox_') || table.startsWith('webchat_')) {
        labels.add('conversas ou mensagens vinculadas');
      } else if (
        table.startsWith('crm_') ||
        table.startsWith('agency_sales_')
      ) {
        labels.add('oportunidades ou atividades de CRM vinculadas');
      } else if (
        table.startsWith('finance_') ||
        table.startsWith('agency_contract_') ||
        table === 'quotes'
      ) {
        labels.add('histórico comercial, contratual ou financeiro vinculado');
      } else {
        labels.add('registros relacionados que precisam ser preservados');
      }
    }
    return [...labels].join(' e ');
  }

  /** `{ contact: null }` until /settings/company has a name. */
  async getSelfContact(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const contact = await syncAgencySelfContact(
      this.contactsRepo.manager,
      { tenantId: ctx.tenantId, workspaceId },
      { onlyIfMissing: true },
    );
    if (!contact) return { contact: null };
    const profile = await this.profilesRepo.findOne({
      where: { workspaceId, contactId: contact.id },
    });
    return {
      contact: {
        id: contact.id,
        displayName: contact.displayName,
        legalName: contact.legalName,
        documentNumber: contact.documentNumber,
        avatarUrl: profile?.avatarUrl ?? null,
      },
    };
  }

  async listContacts(ctx: RequestContext, query: ListAgencyContactsQuery = {}) {
    const workspaceId = this.requireWorkspaceId(ctx);
    // The agency's own contact exists by default; a failure never blocks the list.
    await syncAgencySelfContact(
      this.contactsRepo.manager,
      { tenantId: ctx.tenantId, workspaceId },
      { onlyIfMissing: true },
    ).catch(() => null);
    const limit = this.normalizeLimit(query.limit);
    const offset = this.normalizeOffset(query.offset);

    const builder = this.contactsRepo
      .createQueryBuilder('contact')
      .where('contact.tenantId = :tenantId', { tenantId: ctx.tenantId })
      .andWhere('contact.workspaceId = :workspaceId', {
        workspaceId,
      })
      .orderBy('contact.updatedAt', 'DESC')
      .take(limit)
      .skip(offset);

    const company = leadFlowContactCompany(ctx);
    if (company)
      builder.andWhere(
        `EXISTS(SELECT 1 FROM leadflow_contact_companies lcc
      WHERE lcc.contact_id=contact.id AND lcc.tenant_id=:lfTenant AND lcc.workspace_id=:lfWorkspace
      AND lcc.agency_client_id=:lfClient AND lcc.company_context_id=:lfCompany AND lcc.scope_kind='company')`,
        {
          lfTenant: company.tenantId,
          lfWorkspace: company.workspaceId,
          lfClient: company.agencyClientId,
          lfCompany: company.companyContextId,
        },
      );

    if (query.q?.trim()) {
      builder.andWhere('contact.displayName ILIKE :q', {
        q: `%${query.q.trim()}%`,
      });
    }

    if (query.type) {
      builder.andWhere('contact.type = :type', { type: query.type });
    }

    if (query.status) {
      builder.andWhere('contact.status = :status', { status: query.status });
    }

    if (query.lifecycleStage) {
      builder.andWhere(':lifecycleStage = ANY(contact.lifecycleStages)', {
        lifecycleStage: query.lifecycleStage,
      });
    }

    if (query.source) {
      builder.andWhere('contact.source = :source', { source: query.source });
    }

    if (query.listId) {
      builder.innerJoin(
        ContactListMemberEntity,
        'listMember',
        'listMember.contactId = contact.id AND listMember.listId = :listId',
        { listId: query.listId },
      );
    }

    const [contacts, total] = await builder.getManyAndCount();
    const contactIds = contacts.map((contact) => contact.id);

    if (contactIds.length === 0) {
      return {
        items: [],
        total,
        limit,
        offset,
      };
    }

    const [profiles, methods, tagAssignments, companyLinks] = await Promise.all(
      [
        this.profilesRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            contactId: In(contactIds),
          },
        }),
        this.methodsRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            contactId: In(contactIds),
          },
          order: { isPrimary: 'DESC', createdAt: 'ASC' },
        }),
        this.tagAssignmentsRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            contactId: In(contactIds),
          },
        }),
        this.companyLinksRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            personContactId: In(contactIds),
            status: 'active',
          },
        }),
      ],
    );

    const companyIds = [
      ...new Set(companyLinks.map((link) => link.companyContactId)),
    ];
    const companies = companyIds.length
      ? await this.contactsRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            id: In(companyIds),
            type: 'organization',
            status: 'active',
          },
        })
      : [];
    const companyById = new Map(
      companies.map((company) => [company.id, company]),
    );
    const companiesByPersonId = new Map<
      string,
      Array<{ id: string; displayName: string }>
    >();
    companyLinks.forEach((link) => {
      const company = companyById.get(link.companyContactId);
      if (!company) return;
      const current = companiesByPersonId.get(link.personContactId) ?? [];
      current.push({ id: company.id, displayName: company.displayName });
      companiesByPersonId.set(link.personContactId, current);
    });

    const tagIds = [
      ...new Set(tagAssignments.map((assignment) => assignment.tagId)),
    ];
    const tags =
      tagIds.length > 0
        ? await this.tagsRepo.find({
            where: {
              tenantId: ctx.tenantId,
              workspaceId,
              id: In(tagIds),
            },
            order: { name: 'ASC' },
          })
        : [];

    const profileByContactId = new Map(
      profiles.map((profile) => [profile.contactId, profile]),
    );
    const methodsByContactId = new Map<string, ContactMethodEntity[]>();
    const tagsById = new Map(tags.map((tag) => [tag.id, tag]));
    const tagsByContactId = new Map<string, ContactTagEntity[]>();

    methods.forEach((method) => {
      const current = methodsByContactId.get(method.contactId) ?? [];
      current.push(method);
      methodsByContactId.set(method.contactId, current);
    });

    tagAssignments.forEach((assignment) => {
      const tag = tagsById.get(assignment.tagId);
      if (!tag) return;

      const current = tagsByContactId.get(assignment.contactId) ?? [];
      current.push(tag);
      tagsByContactId.set(assignment.contactId, current);
    });

    const items = contacts.map((contact) => {
      const contactMethods = methodsByContactId.get(contact.id) ?? [];
      const primaryEmail = contactMethods.find(
        (method) => method.type === 'email',
      );
      const primaryPhone =
        contactMethods.find((method) => method.type === 'whatsapp') ??
        contactMethods.find((method) => method.type === 'phone');
      const profile = profileByContactId.get(contact.id);

      return {
        ...contact,
        avatarUrl: profile?.avatarUrl ?? null,
        tags: tagsByContactId.get(contact.id) ?? [],
        primaryEmail: primaryEmail?.value ?? null,
        primaryPhone: primaryPhone?.value ?? null,
        relatedCompanies: companiesByPersonId.get(contact.id) ?? [],
      };
    });

    return {
      items,
      total,
      limit,
      offset,
    };
  }

  async listLists(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.ensureLeadFlowSystemList(ctx);

    return this.listsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
      },
      order: {
        name: 'ASC',
      },
    });
  }

  async createList(ctx: RequestContext, dto: CreateContactListDto) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const parentListId = await this.resolveParentListId(
      ctx,
      null,
      dto.parentListId,
    );

    const list = this.listsRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      name: dto.name.trim(),
      description: dto.description?.trim() || null,
      color: dto.color ?? '#2563EB',
      parentListId,
      visibility: dto.visibility ?? 'workspace',
      isSystem: false,
      isProtected: false,
      sourceProduct: null,
      sourceContext: null,
      createdByUserId: ctx.userId ?? null,
    });

    return this.listsRepo.save(list);
  }

  async patchList(
    ctx: RequestContext,
    listId: string,
    dto: PatchContactListDto,
  ) {
    const list = await this.findListOrFail(ctx, listId);

    if (list.isProtected) {
      const attemptsToChangeProtectedFields =
        dto.name !== undefined ||
        dto.parentListId !== undefined ||
        dto.visibility !== undefined;

      if (attemptsToChangeProtectedFields) {
        throw new BadRequestException(
          'This contact list is protected and cannot be renamed, moved or have its visibility changed.',
        );
      }
    }

    if (dto.name !== undefined) list.name = dto.name.trim();
    if (dto.description !== undefined) {
      list.description = dto.description?.trim() || null;
    }
    if (dto.color !== undefined) list.color = dto.color;
    if (dto.parentListId !== undefined) {
      list.parentListId = await this.resolveParentListId(
        ctx,
        list.id,
        dto.parentListId,
      );
    }
    if (dto.visibility !== undefined) list.visibility = dto.visibility;

    return this.listsRepo.save(list);
  }

  async deleteList(
    ctx: RequestContext,
    listId: string,
    options: DeleteListOptions = {},
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const list = await this.findListOrFail(ctx, listId);

    if (list.isProtected) {
      throw new BadRequestException(
        'This contact list is protected and cannot be deleted.',
      );
    }

    const members = await this.listMembersRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        listId: list.id,
      },
    });

    if (options.contactAction === 'move') {
      if (!options.targetListId) {
        throw new BadRequestException('Target list is required.');
      }

      if (options.targetListId === list.id) {
        throw new BadRequestException('Target list must be different.');
      }

      await this.findListOrFail(ctx, options.targetListId);

      for (const member of members) {
        const existing = await this.listMembersRepo.findOne({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            listId: options.targetListId,
            contactId: member.contactId,
          },
        });

        if (!existing) {
          await this.listMembersRepo.save(
            this.listMembersRepo.create({
              tenantId: ctx.tenantId,
              workspaceId,
              listId: options.targetListId,
              contactId: member.contactId,
              addedByUserId: ctx.userId ?? null,
            }),
          );
        }
      }
    }

    await this.listMembersRepo.delete({
      tenantId: ctx.tenantId,
      workspaceId,
      listId: list.id,
    });

    await this.listsRepo.update(
      {
        tenantId: ctx.tenantId,
        workspaceId,
        parentListId: list.id,
      },
      { parentListId: null },
    );

    await this.listsRepo.delete({
      id: list.id,
      tenantId: ctx.tenantId,
      workspaceId,
    });

    return { deleted: true };
  }

  private async findListOrFail(ctx: RequestContext, listId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const list = await this.listsRepo.findOne({
      where: {
        id: listId,
        tenantId: ctx.tenantId,
        workspaceId,
      },
    });

    if (!list) {
      throw new NotFoundException('Contact list not found.');
    }

    return list;
  }

  private async resolveParentListId(
    ctx: RequestContext,
    currentListId: string | null,
    parentListId?: string | null,
  ) {
    if (!parentListId) return null;

    if (currentListId && parentListId === currentListId) {
      throw new BadRequestException('A list cannot be its own parent.');
    }

    const parent = await this.findListOrFail(ctx, parentListId);

    if (parent.isProtected && parent.sourceProduct === 'leadflow') {
      return parent.id;
    }

    return parent.id;
  }

  async listIdentificationTypes(ctx: RequestContext) {
    await this.ensureDefaultIdentificationTypes(ctx);

    const workspaceId = this.requireWorkspaceId(ctx);

    return this.identificationTypesRepo.find({
      where: { tenantId: ctx.tenantId, workspaceId },
      order: { position: 'ASC', name: 'ASC' },
    });
  }

  async createIdentificationType(
    ctx: RequestContext,
    dto: CreateAgencyContactIdentificationTypeDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const code = this.normalizeCode(dto.code);

    return this.identificationTypesRepo.save(
      this.identificationTypesRepo.create({
        tenantId: ctx.tenantId,
        workspaceId,
        name: dto.name.trim(),
        code,
        isSystem: false,
        isProtected: false,
        position: 100,
      }),
    );
  }

  async updateIdentificationType(
    ctx: RequestContext,
    id: string,
    dto: UpdateAgencyContactIdentificationTypeDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const item = await this.identificationTypesRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId },
    });

    if (!item) {
      throw new NotFoundException('Identification type not found.');
    }

    if (item.isProtected) {
      throw new BadRequestException(
        'This identification type is protected and cannot be edited.',
      );
    }

    if (dto.name !== undefined) item.name = dto.name.trim();
    if (dto.code !== undefined) item.code = this.normalizeCode(dto.code);

    return this.identificationTypesRepo.save(item);
  }

  async deleteIdentificationType(ctx: RequestContext, id: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const item = await this.identificationTypesRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId },
    });

    if (!item) {
      throw new NotFoundException('Identification type not found.');
    }

    if (item.isProtected) {
      throw new BadRequestException(
        'This identification type is protected and cannot be deleted.',
      );
    }

    await this.identificationTypesRepo.delete({
      id,
      tenantId: ctx.tenantId,
      workspaceId,
    });

    return { deleted: true };
  }

  async listBanks(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);

    return this.banksRepo.find({
      where: { tenantId: ctx.tenantId, workspaceId },
      order: { name: 'ASC' },
    });
  }

  async createBank(ctx: RequestContext, dto: CreateAgencyBankDto) {
    const workspaceId = this.requireWorkspaceId(ctx);

    return this.banksRepo.save(
      this.banksRepo.create({
        tenantId: ctx.tenantId,
        workspaceId,
        name: dto.name.trim(),
        bicSwift: this.optionalString(dto.bicSwift),
        street: this.optionalString(dto.street),
        number: this.optionalString(dto.number),
        complement: this.optionalString(dto.complement),
        district: this.optionalString(dto.district),
        city: this.optionalString(dto.city),
        state: this.optionalString(dto.state),
        postalCode: this.optionalString(dto.postalCode),
        country: this.optionalString(dto.country),
        phone: this.optionalString(dto.phone),
        email: this.optionalString(dto.email),
      }),
    );
  }

  async updateBank(ctx: RequestContext, id: string, dto: UpdateAgencyBankDto) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const bank = await this.banksRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId },
    });

    if (!bank) {
      throw new NotFoundException('Bank not found.');
    }

    if (dto.name !== undefined) bank.name = dto.name.trim();
    if (dto.bicSwift !== undefined)
      bank.bicSwift = this.nullableString(dto.bicSwift);
    if (dto.street !== undefined) bank.street = this.nullableString(dto.street);
    if (dto.number !== undefined) bank.number = this.nullableString(dto.number);
    if (dto.complement !== undefined) {
      bank.complement = this.nullableString(dto.complement);
    }
    if (dto.district !== undefined)
      bank.district = this.nullableString(dto.district);
    if (dto.city !== undefined) bank.city = this.nullableString(dto.city);
    if (dto.state !== undefined) bank.state = this.nullableString(dto.state);
    if (dto.postalCode !== undefined) {
      bank.postalCode = this.nullableString(dto.postalCode);
    }
    if (dto.country !== undefined)
      bank.country = this.nullableString(dto.country);
    if (dto.phone !== undefined) bank.phone = this.nullableString(dto.phone);
    if (dto.email !== undefined) bank.email = this.nullableString(dto.email);

    return this.banksRepo.save(bank);
  }

  async deleteBank(ctx: RequestContext, id: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.banksRepo.delete({
      id,
      tenantId: ctx.tenantId,
      workspaceId,
    });

    return { deleted: true };
  }
  async listBankAccounts(ctx: RequestContext, contactId?: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    return this.bankAccountsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        ...(contactId ? { contactId } : {}),
      },
      order: { createdAt: 'DESC' },
    });
  }

  async createBankAccount(
    ctx: RequestContext,
    dto: CreateAgencyContactBankAccountDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, dto.contactId);

    if (dto.bankId) {
      await this.findBankOrFail(ctx, dto.bankId);
    }

    return this.bankAccountsRepo.save(
      this.bankAccountsRepo.create({
        tenantId: ctx.tenantId,
        workspaceId,
        contactId: dto.contactId,
        bankId: dto.bankId ?? null,
        accountNumber: dto.accountNumber.trim(),
        agencyNumber: this.optionalString(dto.agencyNumber),
        holderName: dto.holderName.trim(),
        canSendMoney: dto.canSendMoney ?? false,
        currency: dto.currency ?? 'BRL',
        iban: this.optionalString(dto.iban),
        notes: this.optionalString(dto.notes),
      }),
    );
  }

  async updateBankAccount(
    ctx: RequestContext,
    id: string,
    dto: UpdateAgencyContactBankAccountDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const account = await this.bankAccountsRepo.findOne({
      where: { id, tenantId: ctx.tenantId, workspaceId },
    });

    if (!account) {
      throw new NotFoundException('Bank account not found.');
    }

    if (dto.contactId !== undefined) {
      await this.findContactOrFail(ctx, dto.contactId);
      account.contactId = dto.contactId;
    }

    if (dto.bankId !== undefined) {
      if (dto.bankId) {
        await this.findBankOrFail(ctx, dto.bankId);
      }

      account.bankId = dto.bankId ?? null;
    }

    if (dto.accountNumber !== undefined) {
      account.accountNumber = dto.accountNumber.trim();
    }
    if (dto.agencyNumber !== undefined) {
      account.agencyNumber = this.nullableString(dto.agencyNumber);
    }
    if (dto.holderName !== undefined) {
      account.holderName = dto.holderName.trim();
    }
    if (dto.canSendMoney !== undefined) {
      account.canSendMoney = dto.canSendMoney;
    }
    if (dto.currency !== undefined) {
      account.currency = dto.currency;
    }
    if (dto.iban !== undefined) {
      account.iban = this.nullableString(dto.iban);
    }
    if (dto.notes !== undefined) {
      account.notes = this.nullableString(dto.notes);
    }

    return this.bankAccountsRepo.save(account);
  }

  async deleteBankAccount(ctx: RequestContext, id: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.bankAccountsRepo.delete({
      id,
      tenantId: ctx.tenantId,
      workspaceId,
    });

    return { deleted: true };
  }

  private async findBankOrFail(ctx: RequestContext, bankId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const bank = await this.banksRepo.findOne({
      where: {
        id: bankId,
        tenantId: ctx.tenantId,
        workspaceId,
      },
    });

    if (!bank) {
      throw new NotFoundException('Bank not found.');
    }

    return bank;
  }

  private async clearPrimaryMethods(
    ctx: RequestContext,
    contactId: string,
    type: string,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.methodsRepo.update(
      {
        tenantId: ctx.tenantId,
        workspaceId,
        contactId,
        type: type as ContactMethodEntity['type'],
        isPrimary: true,
      },
      {
        isPrimary: false,
      },
    );
  }

  async listMethods(ctx: RequestContext, contactId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    return this.methodsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        contactId,
      },
      order: {
        isPrimary: 'DESC',
        createdAt: 'ASC',
      },
    });
  }

  async createMethod(
    ctx: RequestContext,
    contactId: string,
    dto: CreateContactMethodDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    if (dto.isPrimary) {
      await this.clearPrimaryMethods(ctx, contactId, dto.type);
    }

    const method = this.methodsRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      contactId,
      type: dto.type,
      value: dto.value.trim(),
      label: this.optionalString(dto.label),
      isPrimary: dto.isPrimary ?? false,
    });

    return this.methodsRepo.save(method);
  }

  async patchMethod(
    ctx: RequestContext,
    contactId: string,
    methodId: string,
    dto: PatchContactMethodDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    const method = await this.methodsRepo.findOne({
      where: {
        id: methodId,
        tenantId: ctx.tenantId,
        workspaceId,
        contactId,
      },
    });

    if (!method) {
      throw new NotFoundException('Contact method not found.');
    }

    const nextType = dto.type ?? method.type;

    if (dto.isPrimary) {
      await this.clearPrimaryMethods(ctx, contactId, nextType);
    }

    if (dto.type !== undefined) method.type = dto.type;
    if (dto.value !== undefined) method.value = dto.value.trim();
    if (dto.label !== undefined) {
      method.label = this.nullableString(dto.label);
    }
    if (dto.isPrimary !== undefined) method.isPrimary = dto.isPrimary;

    return this.methodsRepo.save(method);
  }

  async deleteMethod(ctx: RequestContext, contactId: string, methodId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    await this.methodsRepo.delete({
      id: methodId,
      tenantId: ctx.tenantId,
      workspaceId,
      contactId,
    });

    return { deleted: true };
  }

  async listAddresses(ctx: RequestContext, contactId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    return this.addressesRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        contactId,
      },
      order: {
        createdAt: 'ASC',
      },
    });
  }

  async createAddress(
    ctx: RequestContext,
    contactId: string,
    dto: CreateContactAddressDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    const address = this.addressesRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      contactId,
      type: dto.type ?? 'main',
      street: this.optionalString(dto.street),
      number: this.optionalString(dto.number),
      complement: this.optionalString(dto.complement),
      district: this.optionalString(dto.district),
      city: this.optionalString(dto.city),
      state: this.optionalString(dto.state),
      postalCode: this.optionalString(dto.postalCode),
      country: this.optionalString(dto.country),
    });

    return this.addressesRepo.save(address);
  }

  async patchAddress(
    ctx: RequestContext,
    contactId: string,
    addressId: string,
    dto: PatchContactAddressDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    const address = await this.addressesRepo.findOne({
      where: {
        id: addressId,
        tenantId: ctx.tenantId,
        workspaceId,
        contactId,
      },
    });

    if (!address) {
      throw new NotFoundException('Contact address not found.');
    }

    if (dto.type !== undefined) address.type = dto.type;
    if (dto.street !== undefined)
      address.street = this.nullableString(dto.street);
    if (dto.number !== undefined)
      address.number = this.nullableString(dto.number);
    if (dto.complement !== undefined) {
      address.complement = this.nullableString(dto.complement);
    }
    if (dto.district !== undefined) {
      address.district = this.nullableString(dto.district);
    }
    if (dto.city !== undefined) address.city = this.nullableString(dto.city);
    if (dto.state !== undefined) address.state = this.nullableString(dto.state);
    if (dto.postalCode !== undefined) {
      address.postalCode = this.nullableString(dto.postalCode);
    }
    if (dto.country !== undefined) {
      address.country = this.nullableString(dto.country);
    }

    return this.addressesRepo.save(address);
  }

  async deleteAddress(
    ctx: RequestContext,
    contactId: string,
    addressId: string,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    await this.addressesRepo.delete({
      id: addressId,
      tenantId: ctx.tenantId,
      workspaceId,
      contactId,
    });

    return { deleted: true };
  }

  async listTags(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);

    return this.tagsRepo
      .createQueryBuilder('tag')
      .leftJoin(
        'contact_tag_assignments',
        'assignment',
        'assignment.tag_id = tag.id',
      )
      .where('tag.tenantId = :tenantId', { tenantId: ctx.tenantId })
      .andWhere('tag.workspaceId = :workspaceId', { workspaceId })
      .groupBy('tag.id')
      .orderBy('COUNT(assignment.id)', 'DESC')
      .addOrderBy('tag.name', 'ASC')
      .getMany();
  }

  async createTag(ctx: RequestContext, dto: CreateContactTagDto) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const tag = this.tagsRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      name: dto.name.trim(),
      color: dto.color ?? '#64748B',
    });

    try {
      return await this.tagsRepo.save(tag);
    } catch {
      throw new ConflictException(
        'A contact tag with this name already exists.',
      );
    }
  }

  async patchTag(ctx: RequestContext, tagId: string, dto: PatchContactTagDto) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const tag = await this.tagsRepo.findOne({
      where: {
        id: tagId,
        tenantId: ctx.tenantId,
        workspaceId,
      },
    });

    if (!tag) {
      throw new NotFoundException('Contact tag not found.');
    }

    if (dto.name !== undefined) tag.name = dto.name.trim();
    if (dto.color !== undefined) tag.color = dto.color;

    return this.tagsRepo.save(tag);
  }

  async deleteTag(ctx: RequestContext, tagId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.tagsRepo.delete({
      id: tagId,
      tenantId: ctx.tenantId,
      workspaceId,
    });

    return { deleted: true };
  }

  async addTagToContact(ctx: RequestContext, contactId: string, tagId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    const tag = await this.tagsRepo.findOne({
      where: {
        id: tagId,
        tenantId: ctx.tenantId,
        workspaceId,
      },
    });

    if (!tag) {
      throw new NotFoundException('Contact tag not found.');
    }

    const existing = await this.tagAssignmentsRepo.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        contactId,
        tagId,
      },
    });

    if (existing) {
      return existing;
    }

    const assignment = this.tagAssignmentsRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      contactId,
      tagId,
    });

    return this.tagAssignmentsRepo.save(assignment);
  }

  async removeTagFromContact(
    ctx: RequestContext,
    contactId: string,
    tagId: string,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, contactId);

    await this.tagAssignmentsRepo.delete({
      tenantId: ctx.tenantId,
      workspaceId,
      contactId,
      tagId,
    });

    return { deleted: true };
  }

  private async syncPrimaryCompany(
    ctx: RequestContext,
    personContactId: string,
    manager?: EntityManager,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const links =
      manager?.getRepository(ContactCompanyLinkEntity) ?? this.companyLinksRepo;
    const contacts = manager?.getRepository(ContactEntity) ?? this.contactsRepo;

    const remainingLinks = await links.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        personContactId,
        status: 'active',
      },
      order: { isPrimary: 'DESC', createdAt: 'ASC' },
    });

    if (
      remainingLinks.length > 0 &&
      !remainingLinks.some((link) => link.isPrimary)
    ) {
      remainingLinks[0].isPrimary = true;
      await links.save(remainingLinks[0]);
    }

    await contacts.update(
      { id: personContactId, tenantId: ctx.tenantId, workspaceId },
      { companyContactId: remainingLinks[0]?.companyContactId ?? null },
    );
  }

  async addCompanyLink(
    ctx: RequestContext,
    personContactId: string,
    companyContactId: string,
    dto: UpdateContactCompanyLinkDto = {},
    manager?: EntityManager,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const links =
      manager?.getRepository(ContactCompanyLinkEntity) ?? this.companyLinksRepo;
    await this.assertPersonCompanyPair(
      ctx,
      personContactId,
      companyContactId,
      manager,
    );

    const existing = await links.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        personContactId,
        companyContactId,
      },
    });

    if (existing?.status === 'active') {
      throw new ConflictException('This person/company link already exists.');
    }

    const activeLinks = await links.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        personContactId,
        status: 'active',
      },
    });
    const nextStatus = dto.status ?? 'active';
    const isPrimary =
      nextStatus === 'active' &&
      (activeLinks.length === 0 || dto.isPrimary === true);
    if (isPrimary && activeLinks.length > 0) {
      await links.update(
        {
          tenantId: ctx.tenantId,
          workspaceId,
          personContactId,
          isPrimary: true,
        },
        { isPrimary: false },
      );
    }

    const saved = await links.save(
      existing
        ? Object.assign(existing, {
            role: dto.role ?? existing.role,
            isPrimary,
            status: nextStatus,
            linkedAt: new Date(),
            unlinkedAt: nextStatus === 'active' ? null : new Date(),
          })
        : links.create({
            tenantId: ctx.tenantId,
            workspaceId,
            personContactId,
            companyContactId,
            role: dto.role ?? null,
            isPrimary,
            status: nextStatus,
            linkedAt: new Date(),
            unlinkedAt: nextStatus === 'active' ? null : new Date(),
          }),
    );

    await this.syncPrimaryCompany(ctx, personContactId, manager);
    return saved;
  }

  async listCompanyLinks(ctx: RequestContext, personContactId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);
    const person = await this.findContactOrFail(ctx, personContactId);
    if (person.type !== 'person') {
      throw new BadRequestException(
        'Company relationships can only be listed for a person contact.',
      );
    }

    const links = await this.companyLinksRepo.find({
      where: { tenantId: ctx.tenantId, workspaceId, personContactId },
      order: { isPrimary: 'DESC', createdAt: 'ASC' },
    });
    const companies = links.length
      ? await this.contactsRepo.find({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            id: In(links.map((link) => link.companyContactId)),
          },
        })
      : [];
    const byId = new Map(companies.map((company) => [company.id, company]));

    return links.flatMap((link) => {
      const company = byId.get(link.companyContactId);
      return company ? [{ ...link, company }] : [];
    });
  }

  async patchCompanyLink(
    ctx: RequestContext,
    personContactId: string,
    companyContactId: string,
    dto: UpdateContactCompanyLinkDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);
    await this.assertPersonCompanyPair(ctx, personContactId, companyContactId);
    const link = await this.companyLinksRepo.findOne({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
        personContactId,
        companyContactId,
      },
    });
    if (!link) throw new NotFoundException('Person/company link not found.');

    if (dto.isPrimary === true) {
      await this.companyLinksRepo.update(
        {
          tenantId: ctx.tenantId,
          workspaceId,
          personContactId,
          isPrimary: true,
        },
        { isPrimary: false },
      );
      link.isPrimary = true;
      link.status = 'active';
      link.unlinkedAt = null;
    } else if (dto.isPrimary === false) {
      link.isPrimary = false;
    }
    if (dto.role !== undefined) link.role = dto.role;
    if (dto.status !== undefined) {
      link.status = dto.status;
      link.unlinkedAt = dto.status === 'active' ? null : new Date();
      if (dto.status !== 'active') link.isPrimary = false;
    }

    const saved = await this.companyLinksRepo.save(link);
    await this.syncPrimaryCompany(ctx, personContactId);
    return saved;
  }

  async removeCompanyLink(
    ctx: RequestContext,
    personContactId: string,
    companyContactId: string,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.findContactOrFail(ctx, personContactId);

    await this.dataSource.transaction(async (manager) => {
      const link = await manager
        .getRepository(ContactCompanyLinkEntity)
        .findOne({
          where: {
            tenantId: ctx.tenantId,
            workspaceId,
            personContactId,
            companyContactId,
            status: 'active',
          },
          lock: { mode: 'pessimistic_write' },
        });
      if (!link) throw new NotFoundException('Person/company link not found.');
      await manager
        .getRepository(ContactCompanyLinkEntity)
        .update(
          { id: link.id, status: 'active' },
          { status: 'inactive', isPrimary: false, unlinkedAt: new Date() },
        );
      if (this.clientAreaMemberships) {
        await this.clientAreaMemberships.revokeForCrmRelationshipInTransaction(
          manager,
          {
            tenantId: ctx.tenantId,
            workspaceId,
            personContactId,
            companyContactId,
            revokedByUserId: ctx.userId ?? null,
          },
        );
      }
    });

    await this.syncPrimaryCompany(ctx, personContactId);

    return { deleted: true };
  }

  async listSegments(ctx: RequestContext) {
    const workspaceId = this.requireWorkspaceId(ctx);

    return this.segmentsRepo.find({
      where: {
        tenantId: ctx.tenantId,
        workspaceId,
      },
      order: {
        name: 'ASC',
      },
    });
  }

  async createSegment(ctx: RequestContext, dto: CreateContactSegmentDto) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const segment = this.segmentsRepo.create({
      tenantId: ctx.tenantId,
      workspaceId,
      name: dto.name.trim(),
      description: this.optionalString(dto.description),
      rulesJson: dto.rulesJson ?? {},
      createdByUserId: ctx.userId ?? null,
    });

    try {
      return await this.segmentsRepo.save(segment);
    } catch {
      throw new ConflictException(
        'A contact segment with this name already exists.',
      );
    }
  }

  async patchSegment(
    ctx: RequestContext,
    segmentId: string,
    dto: PatchContactSegmentDto,
  ) {
    const workspaceId = this.requireWorkspaceId(ctx);

    const segment = await this.segmentsRepo.findOne({
      where: {
        id: segmentId,
        tenantId: ctx.tenantId,
        workspaceId,
      },
    });

    if (!segment) {
      throw new NotFoundException('Contact segment not found.');
    }

    if (dto.name !== undefined) segment.name = dto.name.trim();
    if (dto.description !== undefined) {
      segment.description = this.nullableString(dto.description);
    }
    if (dto.rulesJson !== undefined) {
      segment.rulesJson = dto.rulesJson;
    }

    return this.segmentsRepo.save(segment);
  }

  async deleteSegment(ctx: RequestContext, segmentId: string) {
    const workspaceId = this.requireWorkspaceId(ctx);

    await this.segmentsRepo.delete({
      id: segmentId,
      tenantId: ctx.tenantId,
      workspaceId,
    });

    return { deleted: true };
  }
}
