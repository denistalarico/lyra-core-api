import { randomUUID } from 'crypto';
import { AgencyDataSource } from '../../database/agency-typeorm.datasource';
import { ContactAddressEntity } from '../contacts/entities/contact-address.entity';
import { ContactCompanyLinkEntity } from '../contacts/entities/contact-company-link.entity';
import { ContactEntity } from '../contacts/entities/contact.entity';
import { ContactListEntity } from '../contacts/entities/contact-list.entity';
import { ContactListMemberEntity } from '../contacts/entities/contact-list-member.entity';
import { ContactMethodEntity } from '../contacts/entities/contact-method.entity';
import { ContactSegmentEntity } from '../contacts/entities/contact-segment.entity';
import { ContactTagAssignmentEntity } from '../contacts/entities/contact-tag-assignment.entity';
import { ContactTagEntity } from '../contacts/entities/contact-tag.entity';
import {
  AgencyBankEntity,
  AgencyContactBankAccountEntity,
  AgencyContactIdentificationTypeEntity,
  AgencyContactProfileEntity,
  AgencyContactSourceEntity,
} from './entities/agency-contact-details.entities';
import { AgencyContactsService } from './agency-contacts.service';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { deleteFixtureTenant } from '../../testing/fixture-tenant';

const run = describePostgresIntegration();

run('AgencyContactsService permanent deletion PostgreSQL', () => {
  const tenantId = randomUUID();
  const workspaceId = randomUUID();
  const ctx = { tenantId, workspaceId, userId: randomUUID() };
  let service: AgencyContactsService;

  const resetFixtures = () =>
    deleteFixtureTenant(AgencyDataSource, tenantId, [
      'inbox_domain_outbox',
      'leadflow_event_deliveries',
      'platform_permission_audit_events',
      'inbox_messages',
      'inbox_conversations',
      'crm_opportunities',
      'crm_stages',
      'crm_pipelines',
      'form_submissions',
      'forms',
      'contacts',
    ]);

  beforeAll(async () => {
    if (!AgencyDataSource.isInitialized) await AgencyDataSource.initialize();
    service = new AgencyContactsService(
      AgencyDataSource,
      AgencyDataSource.getRepository(ContactEntity),
      AgencyDataSource.getRepository(ContactListEntity),
      AgencyDataSource.getRepository(ContactListMemberEntity),
      AgencyDataSource.getRepository(ContactMethodEntity),
      AgencyDataSource.getRepository(ContactAddressEntity),
      AgencyDataSource.getRepository(ContactTagEntity),
      AgencyDataSource.getRepository(ContactSegmentEntity),
      AgencyDataSource.getRepository(ContactTagAssignmentEntity),
      AgencyDataSource.getRepository(ContactCompanyLinkEntity),
      AgencyDataSource.getRepository(AgencyContactProfileEntity),
      AgencyDataSource.getRepository(AgencyContactIdentificationTypeEntity),
      AgencyDataSource.getRepository(AgencyContactSourceEntity),
      AgencyDataSource.getRepository(AgencyBankEntity),
      AgencyDataSource.getRepository(AgencyContactBankAccountEntity),
      {} as never,
    );
  });

  afterAll(async () => {
    if (AgencyDataSource.isInitialized) {
      await resetFixtures();
      await AgencyDataSource.destroy();
    }
  });

  beforeEach(resetFixtures);

  async function insertContact(targetWorkspace = workspaceId) {
    const id = randomUUID();
    await AgencyDataSource.query(
      `INSERT INTO contacts (id,tenant_id,workspace_id,type,display_name)
       VALUES ($1,$2,$3,'person','Disposable contact')`,
      [id, tenantId, targetWorkspace],
    );
    return id;
  }

  it('removes an unreferenced contact atomically on the first request', async () => {
    const contactId = await insertContact();
    await expect(
      service.permanentlyDeleteContact(ctx, contactId),
    ).resolves.toEqual({
      deleted: true,
    });
    const [row] = await AgencyDataSource.query<Array<{ count: string }>>(
      'SELECT count(*)::text count FROM contacts WHERE id=$1',
      [contactId],
    );
    expect(row.count).toBe('0');
    await expect(
      service.permanentlyDeleteContact(ctx, contactId),
    ).rejects.toThrow('Contact not found.');
  });

  it('detaches an Inbox conversation and deletes the contact', async () => {
    const contactId = await insertContact();
    const [conversation] = await AgencyDataSource.query<Array<{ id: string }>>(
      `INSERT INTO inbox_conversations
        (tenant_id,workspace_id,contact_id,status,source,business_mode,
         ai_enabled,ownership_state,ownership_version,qualification_status,scope_kind)
       VALUES ($1,$2,$3,'open','whatsapp','general',false,'paused',1,'unknown','agency')
       RETURNING id`,
      [tenantId, workspaceId, contactId],
    );
    await expect(
      service.permanentlyDeleteContact(ctx, contactId),
    ).resolves.toEqual({ deleted: true });
    const [row] = await AgencyDataSource.query<
      Array<{ contact_id: string | null }>
    >('SELECT contact_id FROM inbox_conversations WHERE id=$1', [
      conversation.id,
    ]);
    expect(row.contact_id).toBeNull();
    expect(
      await AgencyDataSource.getRepository(ContactEntity).existsBy({
        id: contactId,
      }),
    ).toBe(false);
  });

  it('detaches a CRM opportunity and clears its contact snapshot', async () => {
    const contactId = await insertContact();
    const pipelineId = randomUUID();
    const stageId = randomUUID();
    await AgencyDataSource.query(
      `INSERT INTO crm_pipelines (id,tenant_id,workspace_id,name,scope_kind)
       VALUES ($1,$2,$3,'Pipeline','agency')`,
      [pipelineId, tenantId, workspaceId],
    );
    await AgencyDataSource.query(
      `INSERT INTO crm_stages (id,tenant_id,workspace_id,pipeline_id,name)
       VALUES ($1,$2,$3,$4,'Novo')`,
      [stageId, tenantId, workspaceId, pipelineId],
    );
    await AgencyDataSource.query(
      `INSERT INTO crm_opportunities
        (tenant_id,workspace_id,pipeline_id,stage_id,contact_id,contact_name,
         contact_email,title,scope_kind)
       VALUES ($1,$2,$3,$4,$5,'Disposable contact','lead@example.com',
               'Opportunity','agency')`,
      [tenantId, workspaceId, pipelineId, stageId, contactId],
    );
    await expect(
      service.permanentlyDeleteContact(ctx, contactId),
    ).resolves.toEqual({ deleted: true });
    const [row] = await AgencyDataSource.query<
      Array<{
        title: string;
        contact_id: string | null;
        contact_name: string | null;
        contact_email: string | null;
      }>
    >(
      `SELECT title, contact_id, contact_name, contact_email
         FROM crm_opportunities WHERE tenant_id=$1`,
      [tenantId],
    );
    expect(row).toEqual({
      title: 'Opportunity',
      contact_id: null,
      contact_name: null,
      contact_email: null,
    });
  });

  it('unlinks a form submission and keeps it on record', async () => {
    const contactId = await insertContact();
    const [form] = await AgencyDataSource.query<Array<{ id: string }>>(
      `INSERT INTO forms
        (tenant_id,workspace_id,type,name,public_key,destination)
       VALUES ($1,$2,'lead_capture','Form',$3,'{}'::jsonb)
       RETURNING id`,
      [tenantId, workspaceId, randomUUID()],
    );
    const [submission] = await AgencyDataSource.query<Array<{ id: string }>>(
      `INSERT INTO form_submissions
        (tenant_id,workspace_id,form_id,schema_version,source,payload,status,
         contact_id,external_lead_id)
       VALUES ($1,$2,$3,1,'meta_lead_ads','{}'::jsonb,'accepted',$4,$5)
       RETURNING id`,
      [tenantId, workspaceId, form.id, contactId, randomUUID()],
    );
    await expect(
      service.permanentlyDeleteContact(ctx, contactId),
    ).resolves.toEqual({ deleted: true });
    const [row] = await AgencyDataSource.query<
      Array<{ contact_id: string | null }>
    >('SELECT contact_id FROM form_submissions WHERE id=$1', [submission.id]);
    expect(row.contact_id).toBeNull();
  });

  it('does not expose or delete a contact from another workspace', async () => {
    const contactId = await insertContact(randomUUID());
    await expect(
      service.permanentlyDeleteContact(ctx, contactId),
    ).rejects.toThrow('Contact not found.');
    expect(
      await AgencyDataSource.getRepository(ContactEntity).existsBy({
        id: contactId,
      }),
    ).toBe(true);
  });

  it('serializes concurrent deletion attempts without false success', async () => {
    const contactId = await insertContact();
    const attempts = await Promise.allSettled([
      service.permanentlyDeleteContact(ctx, contactId),
      service.permanentlyDeleteContact(ctx, contactId),
    ]);
    expect(attempts.filter((item) => item.status === 'fulfilled')).toHaveLength(
      1,
    );
    expect(attempts.filter((item) => item.status === 'rejected')).toHaveLength(
      1,
    );
    expect(
      await AgencyDataSource.getRepository(ContactEntity).existsBy({
        id: contactId,
      }),
    ).toBe(false);
  });
});
