import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Patch,
  Post,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { memoryStorage } from 'multer';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import {
  DangerousAction,
  PermissionsGuard,
  RequireAnyPermission,
  RequirePermission,
  RequireProductEntitlement,
} from '../permissions';
import { ClientAreaExposed } from '../client-area/client-area.decorators';
import { leadFlowContactCompany } from '../contacts/leadflow-contact-company-scope';
import { RequestContextData } from '../../common/context/request-context.decorator';
import type { RequestContext } from '../../common/context/request-context.interface';
import { MAX_IMAGE_UPLOAD_BYTES } from '../../common/files/files.service';
import { AgencyContactsService } from './agency-contacts.service';
import { AgencyContactLookupService } from './agency-contact-lookup.service';
import {
  AgencyContactCompanyLookupDto,
  AgencyContactPostalLookupDto,
} from './dto/agency-contact-lookup.dto';
import { AddContactListMemberDto } from '../contacts/dto/add-contact-list-member.dto';
import { CreateContactListDto } from '../contacts/dto/create-contact-list.dto';
import { PatchContactListDto } from '../contacts/dto/patch-contact-list.dto';
import { CreateContactDto } from '../contacts/dto/create-contact.dto';
import { CreateLeadFlowContactDto } from './dto/create-leadflow-contact.dto';
import { PatchContactDto } from '../contacts/dto/patch-contact.dto';
import { UpdateContactCompanyLinkDto } from '../contacts/dto/contact-company-link.dto';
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
import { CreateContactTagDto } from '../contacts/dto/create-contact-tag.dto';
import { PatchContactTagDto } from '../contacts/dto/patch-contact-tag.dto';
import { CreateContactSegmentDto } from '../contacts/dto/create-contact-segment.dto';
import { PatchContactSegmentDto } from '../contacts/dto/patch-contact-segment.dto';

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

type DeleteAgencyContactListQuery = {
  contactAction?: 'detach' | 'move';
  targetListId?: string;
};

const IMAGE_UPLOAD_OPTIONS = {
  storage: memoryStorage(),
  limits: {
    fileSize: MAX_IMAGE_UPLOAD_BYTES,
  },
  fileFilter: (
    _request: unknown,
    file: Express.Multer.File,
    callback: (error: Error | null, acceptFile: boolean) => void,
  ) => {
    const allowedMimeTypes = new Set([
      'image/jpeg',
      'image/jpg',
      'image/png',
      'image/webp',
    ]);

    if (!allowedMimeTypes.has(file.mimetype)) {
      callback(new BadRequestException('Unsupported image format.'), false);
      return;
    }

    callback(null, true);
  },
};

const CONTACT_VIEW_PERMISSIONS = [
  'shared.contacts.view.assigned',
  'shared.contacts.view.client',
  'shared.contacts.view.department',
  'shared.contacts.view.all',
];

const CONTACT_UPDATE_PERMISSIONS = [
  'shared.contacts.update.assigned',
  'shared.contacts.update.client',
];

@Controller('agency/contacts')
@UseGuards(JwtAuthGuard, PermissionsGuard)
export class AgencyContactsController {
  constructor(
    private readonly agencyContactsService: AgencyContactsService,
    private readonly agencyContactLookupService: AgencyContactLookupService,
  ) {}

  /**
   * Assisted fill (E1): suggestions for the drawer, never a write. POST keeps
   * the CEP/CNPJ in the body, out of URLs and access logs; 200 because
   * nothing is created.
   */
  @Post('lookup/postal')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  lookupPostal(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: AgencyContactPostalLookupDto,
  ) {
    return this.agencyContactLookupService.lookupPostal(ctx, dto);
  }

  @Post('lookup/company')
  @HttpCode(HttpStatus.OK)
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  lookupCompany(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: AgencyContactCompanyLookupDto,
  ) {
    return this.agencyContactLookupService.lookupCompany(ctx, dto);
  }

  @Get('lists')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listLists(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.listLists(ctx);
  }

  @Post('lists')
  @RequirePermission('shared.contacts.update.client')
  createList(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateContactListDto,
  ) {
    return this.agencyContactsService.createList(ctx, dto);
  }

  @Patch('lists/:listId')
  @RequirePermission('shared.contacts.update.client')
  patchList(
    @RequestContextData() ctx: RequestContext,
    @Param('listId') listId: string,
    @Body() dto: PatchContactListDto,
  ) {
    return this.agencyContactsService.patchList(ctx, listId, dto);
  }

  @Delete('lists/:listId')
  @RequirePermission('shared.contacts.delete.owner_only')
  @DangerousAction()
  deleteList(
    @RequestContextData() ctx: RequestContext,
    @Param('listId') listId: string,
    @Query() query: DeleteAgencyContactListQuery,
  ) {
    return this.agencyContactsService.deleteList(ctx, listId, query);
  }

  /** The agency's own contact (from /settings/company), for internal projects. */
  @Get('self')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  getSelfContact(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.getSelfContact(ctx);
  }

  @Get()
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listContacts(
    @RequestContextData() ctx: RequestContext,
    @Query() query: ListAgencyContactsQuery,
  ) {
    return this.agencyContactsService.listContacts(ctx, query);
  }

  @Post()
  @RequirePermission('shared.contacts.create')
  createContact(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateContactDto,
  ) {
    return this.agencyContactsService.createContact(ctx, dto);
  }

  /** Company-only resource routes share the Agency service; legacy shared-contact routes stay Agency-only. */
  private requireLeadFlowCompany(ctx: RequestContext) {
    if (!leadFlowContactCompany(ctx))
      throw new BadRequestException('Company context is required.');
  }

  @Get('leadflow/company-contacts')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listLeadFlowCompanyContacts(
    @RequestContextData() ctx: RequestContext,
    @Query() query: ListAgencyContactsQuery,
  ) {
    this.requireLeadFlowCompany(ctx);
    return this.agencyContactsService.listContacts(ctx, query);
  }

  @Post('leadflow/company-contacts')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.create')
  createLeadFlowCompanyContact(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateLeadFlowContactDto,
  ) {
    this.requireLeadFlowCompany(ctx);
    return this.agencyContactsService.createLeadFlowContact(ctx, dto);
  }

  @Get('leadflow/company-contacts/:contactId')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  getLeadFlowCompanyContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    this.requireLeadFlowCompany(ctx);
    return this.agencyContactsService.getContactDetail(ctx, contactId);
  }

  @Patch('leadflow/company-contacts/:contactId')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  patchLeadFlowCompanyContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Body() dto: PatchContactDto,
  ) {
    this.requireLeadFlowCompany(ctx);
    return this.agencyContactsService.patchContact(ctx, contactId, dto);
  }

  // 2026-12-23: custom origins of the selected client, or of the Agency itself
  // without a client (system origins come along, read-only). Writes follow the
  // folders policy: Manager and up.
  @Get('leadflow/company-sources')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listLeadFlowCompanySources(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.listContactSources(ctx);
  }

  @Post('leadflow/company-sources')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.lists.manage.manager')
  createLeadFlowCompanySource(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateAgencyContactSourceDto,
  ) {
    return this.agencyContactsService.createContactSource(ctx, dto);
  }

  @Patch('leadflow/company-sources/:sourceId')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.lists.manage.manager')
  patchLeadFlowCompanySource(
    @RequestContextData() ctx: RequestContext,
    @Param('sourceId') sourceId: string,
    @Body() dto: UpdateAgencyContactSourceDto,
  ) {
    return this.agencyContactsService.updateContactSource(ctx, sourceId, dto);
  }

  @Delete('leadflow/company-sources/:sourceId')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.lists.manage.manager')
  deleteLeadFlowCompanySource(
    @RequestContextData() ctx: RequestContext,
    @Param('sourceId') sourceId: string,
  ) {
    return this.agencyContactsService.deleteContactSource(ctx, sourceId);
  }

  @Get('leadflow/company-list')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  getLeadFlowCompanyContactList(@RequestContextData() ctx: RequestContext) {
    this.requireLeadFlowCompany(ctx);
    return this.agencyContactsService.getLeadFlowClientList(ctx);
  }

  // 2026-12-18: the company's folder tree. Reads follow the contacts view;
  // every write is Manager and up (`shared.contacts.lists.manage.manager`).
  @Get('leadflow/company-lists')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listLeadFlowCompanyLists(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.listLeadFlowCompanyLists(ctx);
  }

  @Post('leadflow/company-lists')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.lists.manage.manager')
  createLeadFlowCompanyList(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateContactListDto,
  ) {
    return this.agencyContactsService.createLeadFlowCompanyList(ctx, dto);
  }

  @Patch('leadflow/company-lists/:listId')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.lists.manage.manager')
  patchLeadFlowCompanyList(
    @RequestContextData() ctx: RequestContext,
    @Param('listId') listId: string,
    @Body() dto: PatchContactListDto,
  ) {
    return this.agencyContactsService.patchLeadFlowCompanyList(
      ctx,
      listId,
      dto,
    );
  }

  @Delete('leadflow/company-lists/:listId')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.lists.manage.manager')
  deleteLeadFlowCompanyList(
    @RequestContextData() ctx: RequestContext,
    @Param('listId') listId: string,
    @Query() query: DeleteAgencyContactListQuery,
  ) {
    return this.agencyContactsService.deleteLeadFlowCompanyList(
      ctx,
      listId,
      query,
    );
  }

  @Post('leadflow/company-lists/:listId/members')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.lists.manage.manager')
  addLeadFlowCompanyListMember(
    @RequestContextData() ctx: RequestContext,
    @Param('listId') listId: string,
    @Body() dto: AddContactListMemberDto,
  ) {
    return this.agencyContactsService.addLeadFlowCompanyListMember(
      ctx,
      listId,
      dto.contactId,
    );
  }

  @Delete('leadflow/company-lists/:listId/members/:contactId')
  @ClientAreaExposed('leadflow_crm')
  @RequireProductEntitlement('leadflow')
  @RequirePermission('shared.contacts.lists.manage.manager')
  removeLeadFlowCompanyListMember(
    @RequestContextData() ctx: RequestContext,
    @Param('listId') listId: string,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.removeLeadFlowCompanyListMember(
      ctx,
      listId,
      contactId,
    );
  }

  @Post('leadflow')
  @RequirePermission('shared.contacts.create')
  createLeadFlowContact(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateLeadFlowContactDto,
  ) {
    return this.agencyContactsService.createLeadFlowContact(ctx, dto);
  }

  @Get('leadflow/client-list')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  getLeadFlowClientList(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.getLeadFlowClientList(ctx);
  }

  @Get('defaults')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  getDefaults(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.getDefaults(ctx);
  }

  @Get('identification-types')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listIdentificationTypes(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.listIdentificationTypes(ctx);
  }

  @Post('identification-types')
  @RequirePermission('shared.contacts.settings.manage.admin')
  createIdentificationType(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateAgencyContactIdentificationTypeDto,
  ) {
    return this.agencyContactsService.createIdentificationType(ctx, dto);
  }

  @Patch('identification-types/:id')
  @RequirePermission('shared.contacts.settings.manage.admin')
  updateIdentificationType(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateAgencyContactIdentificationTypeDto,
  ) {
    return this.agencyContactsService.updateIdentificationType(ctx, id, dto);
  }

  @Delete('identification-types/:id')
  @RequirePermission('shared.contacts.settings.manage.admin')
  @DangerousAction()
  deleteIdentificationType(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.agencyContactsService.deleteIdentificationType(ctx, id);
  }

  @Get('sources')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listContactSources(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.listContactSources(ctx);
  }

  @Post('sources')
  @RequirePermission('shared.contacts.settings.manage.admin')
  createContactSource(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateAgencyContactSourceDto,
  ) {
    return this.agencyContactsService.createContactSource(ctx, dto);
  }

  @Patch('sources/:id')
  @RequirePermission('shared.contacts.settings.manage.admin')
  updateContactSource(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateAgencyContactSourceDto,
  ) {
    return this.agencyContactsService.updateContactSource(ctx, id, dto);
  }

  @Delete('sources/:id')
  @RequirePermission('shared.contacts.settings.manage.admin')
  @DangerousAction()
  deleteContactSource(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.agencyContactsService.deleteContactSource(ctx, id);
  }

  @Get('banks')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listBanks(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.listBanks(ctx);
  }

  @Post('banks')
  @RequirePermission('shared.contacts.settings.manage.admin')
  createBank(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateAgencyBankDto,
  ) {
    return this.agencyContactsService.createBank(ctx, dto);
  }

  @Patch('banks/:id')
  @RequirePermission('shared.contacts.settings.manage.admin')
  updateBank(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateAgencyBankDto,
  ) {
    return this.agencyContactsService.updateBank(ctx, id, dto);
  }

  @Delete('banks/:id')
  @RequirePermission('shared.contacts.settings.manage.admin')
  @DangerousAction()
  deleteBank(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.agencyContactsService.deleteBank(ctx, id);
  }

  @Get('bank-accounts')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listBankAccounts(
    @RequestContextData() ctx: RequestContext,
    @Query('contactId') contactId?: string,
  ) {
    return this.agencyContactsService.listBankAccounts(ctx, contactId);
  }

  @Post('bank-accounts')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  createBankAccount(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateAgencyContactBankAccountDto,
  ) {
    return this.agencyContactsService.createBankAccount(ctx, dto);
  }

  @Patch('bank-accounts/:id')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  updateBankAccount(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
    @Body() dto: UpdateAgencyContactBankAccountDto,
  ) {
    return this.agencyContactsService.updateBankAccount(ctx, id, dto);
  }

  @Delete('bank-accounts/:id')
  @RequirePermission('shared.contacts.settings.manage.admin')
  @DangerousAction()
  deleteBankAccount(
    @RequestContextData() ctx: RequestContext,
    @Param('id') id: string,
  ) {
    return this.agencyContactsService.deleteBankAccount(ctx, id);
  }

  @Get('tags')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listTags(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.listTags(ctx);
  }

  @Post('tags')
  @RequirePermission('shared.contacts.settings.manage.admin')
  createTag(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateContactTagDto,
  ) {
    return this.agencyContactsService.createTag(ctx, dto);
  }

  @Patch('tags/:tagId')
  @RequirePermission('shared.contacts.settings.manage.admin')
  patchTag(
    @RequestContextData() ctx: RequestContext,
    @Param('tagId') tagId: string,
    @Body() dto: PatchContactTagDto,
  ) {
    return this.agencyContactsService.patchTag(ctx, tagId, dto);
  }

  @Delete('tags/:tagId')
  @RequirePermission('shared.contacts.settings.manage.admin')
  @DangerousAction()
  deleteTag(
    @RequestContextData() ctx: RequestContext,
    @Param('tagId') tagId: string,
  ) {
    return this.agencyContactsService.deleteTag(ctx, tagId);
  }

  @Get('segments')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listSegments(@RequestContextData() ctx: RequestContext) {
    return this.agencyContactsService.listSegments(ctx);
  }

  @Post('segments')
  @RequirePermission('shared.contacts.settings.manage.admin')
  createSegment(
    @RequestContextData() ctx: RequestContext,
    @Body() dto: CreateContactSegmentDto,
  ) {
    return this.agencyContactsService.createSegment(ctx, dto);
  }

  @Patch('segments/:segmentId')
  @RequirePermission('shared.contacts.settings.manage.admin')
  patchSegment(
    @RequestContextData() ctx: RequestContext,
    @Param('segmentId') segmentId: string,
    @Body() dto: PatchContactSegmentDto,
  ) {
    return this.agencyContactsService.patchSegment(ctx, segmentId, dto);
  }

  @Delete('segments/:segmentId')
  @RequirePermission('shared.contacts.settings.manage.admin')
  @DangerousAction()
  deleteSegment(
    @RequestContextData() ctx: RequestContext,
    @Param('segmentId') segmentId: string,
  ) {
    return this.agencyContactsService.deleteSegment(ctx, segmentId);
  }

  @Get(':contactId/methods')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listMethods(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.listMethods(ctx, contactId);
  }

  @Post(':contactId/methods')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  createMethod(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Body() dto: CreateContactMethodDto,
  ) {
    return this.agencyContactsService.createMethod(ctx, contactId, dto);
  }

  @Patch(':contactId/methods/:methodId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  patchMethod(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('methodId') methodId: string,
    @Body() dto: PatchContactMethodDto,
  ) {
    return this.agencyContactsService.patchMethod(
      ctx,
      contactId,
      methodId,
      dto,
    );
  }

  @Delete(':contactId/methods/:methodId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  deleteMethod(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('methodId') methodId: string,
  ) {
    return this.agencyContactsService.deleteMethod(ctx, contactId, methodId);
  }

  @Get(':contactId/addresses')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listAddresses(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.listAddresses(ctx, contactId);
  }

  @Post(':contactId/addresses')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  createAddress(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Body() dto: CreateContactAddressDto,
  ) {
    return this.agencyContactsService.createAddress(ctx, contactId, dto);
  }

  @Patch(':contactId/addresses/:addressId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  patchAddress(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('addressId') addressId: string,
    @Body() dto: PatchContactAddressDto,
  ) {
    return this.agencyContactsService.patchAddress(
      ctx,
      contactId,
      addressId,
      dto,
    );
  }

  @Delete(':contactId/addresses/:addressId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  deleteAddress(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('addressId') addressId: string,
  ) {
    return this.agencyContactsService.deleteAddress(ctx, contactId, addressId);
  }

  @Post(':contactId/tags/:tagId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  addTagToContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('tagId') tagId: string,
  ) {
    return this.agencyContactsService.addTagToContact(ctx, contactId, tagId);
  }

  @Delete(':contactId/tags/:tagId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  removeTagFromContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('tagId') tagId: string,
  ) {
    return this.agencyContactsService.removeTagFromContact(
      ctx,
      contactId,
      tagId,
    );
  }

  @Post(':contactId/companies/:companyContactId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  addCompanyLink(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('companyContactId') companyContactId: string,
    @Body() dto: UpdateContactCompanyLinkDto,
  ) {
    return this.agencyContactsService.addCompanyLink(
      ctx,
      contactId,
      companyContactId,
      dto,
    );
  }

  @Get(':contactId/companies')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  listCompanyLinks(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.listCompanyLinks(ctx, contactId);
  }

  @Patch(':contactId/companies/:companyContactId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  patchCompanyLink(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('companyContactId') companyContactId: string,
    @Body() dto: UpdateContactCompanyLinkDto,
  ) {
    return this.agencyContactsService.patchCompanyLink(
      ctx,
      contactId,
      companyContactId,
      dto,
    );
  }

  @Delete(':contactId/companies/:companyContactId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  removeCompanyLink(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Param('companyContactId') companyContactId: string,
  ) {
    return this.agencyContactsService.removeCompanyLink(
      ctx,
      contactId,
      companyContactId,
    );
  }

  @Get(':contactId/detail')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  getContactDetail(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.getContactDetail(ctx, contactId);
  }

  @Patch(':contactId/profile')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  updateContactProfile(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Body() dto: UpdateAgencyContactProfileDto,
  ) {
    return this.agencyContactsService.updateContactProfile(ctx, contactId, dto);
  }

  @Post(':contactId/profile/avatar')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  @UseInterceptors(FileInterceptor('file', IMAGE_UPLOAD_OPTIONS))
  uploadContactAvatar(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) {
      throw new BadRequestException('Image file is required.');
    }

    return this.agencyContactsService.uploadContactAvatar(ctx, contactId, file);
  }

  @Get(':contactId')
  @RequireAnyPermission(...CONTACT_VIEW_PERMISSIONS)
  getContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.getContact(ctx, contactId);
  }

  @Patch(':contactId')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  patchContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
    @Body() dto: PatchContactDto,
  ) {
    return this.agencyContactsService.patchContact(ctx, contactId, dto);
  }

  @Delete(':contactId/permanent')
  @RequirePermission('shared.contacts.delete.owner_only')
  @DangerousAction()
  permanentlyDeleteContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.permanentlyDeleteContact(ctx, contactId);
  }

  @Post(':contactId/archive')
  @RequireAnyPermission(...CONTACT_UPDATE_PERMISSIONS)
  archiveContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.deleteContact(ctx, contactId);
  }

  /** @deprecated Use POST /:contactId/archive. Kept for existing clients. */
  @Delete(':contactId')
  @RequirePermission('shared.contacts.delete.owner_only')
  @DangerousAction()
  deleteContact(
    @RequestContextData() ctx: RequestContext,
    @Param('contactId') contactId: string,
  ) {
    return this.agencyContactsService.deleteContact(ctx, contactId);
  }
}
