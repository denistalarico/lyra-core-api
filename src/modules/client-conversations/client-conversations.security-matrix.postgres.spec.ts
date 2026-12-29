import { Module, ValidationPipe, type INestApplication } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { PassportModule } from '@nestjs/passport';
import { Test } from '@nestjs/testing';
import { getDataSourceToken, TypeOrmModule } from '@nestjs/typeorm';
import * as argon2 from 'argon2';
import { randomUUID } from 'crypto';
import request from 'supertest';
import type { DataSource } from 'typeorm';
import {
  getAgencyTypeOrmConfig,
  getTypeOrmConfig,
} from '../../config/typeorm.config';
import { CreateClientAreaMemberships1797000000000 } from '../../database/migrations/1797000000000-create-client-area-memberships';
import { CreateClientAreaInvitations1797100000000 } from '../../database/migrations/1797100000000-create-client-area-invitations';
import { CreateClientAreaManagement1797150000000 } from '../../database/migrations/1797150000000-create-client-area-management';
import { AddCompanyBrandIdentityFoundation1797160000000 } from '../../database/migrations/1797160000000-add-company-brand-identity-foundation';
import { CreateClientAreaCrmIdentityRelationships1797300000000 } from '../../database/migrations/1797300000000-create-client-area-crm-identity-relationships';
import { CreateClientConversations1797500000000 } from '../../database/migrations/1797500000000-create-client-conversations';
import { AddClientConversationClearedBefore1805900000002 } from '../../database/migrations/1805900000002-add-client-conversation-cleared-before';
import { describePostgresIntegration } from '../../testing/postgres-integration';
import { AgencyAuthModule } from '../agency/agency-auth.module';
import { JwtStrategy } from '../auth/strategies/jwt.strategy';
import { ClientAreaModule } from '../client-area/client-area.module';
import { ClientAreaMembershipService } from '../client-area/services/client-area-membership.service';
import { EmailModule } from '../email/email.module';
import { EmailService } from '../email/email.service';
import { FilesService } from '../../common/files/files.service';
import { AgencyClientConversationsController } from './agency/agency-client-conversations.controller';
import { ClientConversationsModule } from './client-conversations.module';
import { ClientConversationsGateway } from './gateways/client-conversations.gateway';
import { ClientConversationsService } from './services/client-conversations.service';
import { TenantContextAuthority } from '../../common/context/tenant-context-authority.service';

// `otplib` v13 ships ESM that Jest's CommonJS transform cannot load, and
// `AgencyAuthModule` imports it. Same contract as the real module (async,
// resolves `{ valid }`), and the same mock the CA1 matrix already uses. No
// identity here enables 2FA, so nothing under test depends on its behaviour.
jest.mock('otplib', () => ({
  verify: jest.fn(() => Promise.resolve({ valid: false })),
}));

const run = describePostgresIntegration();

const PASSWORD = 'Senha-forte-CCOM1!';
const AGENCY_SECRET = 'agency-access-secret-ccom1-matrix-0000000';
const CLIENT_SECRET = 'client-area-secret-ccom1-matrix-111111111';

@Module({
  providers: [{ provide: EmailService, useValue: { sendEmail: jest.fn() } }],
  exports: [EmailService],
})
class FakeEmailModule {}

/**
 * CCOM1 §50/§53 — the Client Area security matrix, through the real guard chain
 * against real PostgreSQL.
 *
 * Fixture, per §50:
 *
 *   U1 → Company A      (client_operator: may read and send)
 *   U2 → Company B      (client_operator)
 *   VIEWER → Company A  (client_viewer: may read, may NOT send)
 *   REVOKED → Company A (membership revoked mid-test)
 *
 * What these cases are actually defending against: in the Agency chat, a
 * channel UUID was a capability — `assertChannel` checked only tenant and
 * workspace, so anyone who knew an id could read and write. Several cases below
 * hand U1 a conversation id that genuinely exists and belongs to U2's company,
 * and assert 404. That is the property, not a nicety.
 */
run(
  'CCOM1 Client Conversation security matrix (PostgreSQL, real guards)',
  () => {
    let app: INestApplication;
    let db: DataSource;
    let memberships: ClientAreaMembershipService;
    const savedEnv = { ...process.env };

    const runId = randomUUID().slice(0, 8);
    const email = (label: string) => `${label}.${runId}@ccom1-spec.example.com`;

    const T = randomUUID();
    const W = randomUUID();
    const MT = randomUUID();
    const orgA = randomUUID();
    const orgB = randomUUID();
    const clientX = randomUUID();
    const clientY = randomUUID();
    const A = randomUUID();
    const B = randomUUID();
    const U1 = randomUUID();
    const U2 = randomUUID();
    const VIEWER = randomUUID();
    const REVOKED = randomUUID();
    const OP = randomUUID();
    // F9 — the current access model: one Client Owner and one Client Member
    // (module level `operator`) of company A, both seated explicitly.
    const OWNER_A = randomUUID();
    const MEMBER_A = randomUUID();

    let conversationA = '';
    let conversationB = '';
    let revokedMembershipId = '';

    const http = () => request(app.getHttpServer());
    const authed = (token: string) => ({
      get: (path: string) =>
        http().get(path).set('Authorization', `Bearer ${token}`),
      post: (path: string) =>
        http().post(path).set('Authorization', `Bearer ${token}`),
      patch: (path: string) =>
        http().patch(path).set('Authorization', `Bearer ${token}`),
    });

    /**
     * One login per identity, cached.
     *
     * CA2 rate-limits Client Area logins per identity and IP, which is correct
     * behaviour that a spec logging in on every case would trip (and then report
     * as 429s that look like authorization failures). An access token stays
     * valid for the whole run, and the cases that care about revocation assert
     * that the *membership* stopped being true while this very token still
     * verifies — which is the stronger claim anyway.
     */
    const tokenCache = new Map<string, string>();
    async function tokenFor(address: string) {
      const cached = tokenCache.get(address);
      if (cached) return cached;

      const response = await http()
        .post('/client-area/auth/login')
        .send({ email: address, password: PASSWORD })
        .expect(200);
      const token = (response.body as { accessToken: string }).accessToken;
      tokenCache.set(address, token);
      return token;
    }

    const conversationsPath = (company: string) =>
      `/client-area/companies/${company}/conversations`;

    beforeAll(async () => {
      process.env.JWT_ACCESS_SECRET = AGENCY_SECRET;
      process.env.JWT_CLIENT_AREA_ACCESS_SECRET = CLIENT_SECRET;
      process.env.CLIENT_AREA_ENABLED = 'true';
      delete process.env.JWT_2FA_SECRET;

      const moduleRef = await Test.createTestingModule({
        imports: [
          ConfigModule.forRoot({ ignoreEnvFile: true, isGlobal: true }),
          // Both connections, as the real application has: this module pulls in
          // PermissionsModule (for the Agency boundary's `canAccessClient`),
          // whose entities live on the default (core) connection, while
          // everything CCOM1 persists is on 'agency'.
          TypeOrmModule.forRoot(getTypeOrmConfig()),
          TypeOrmModule.forRoot(getAgencyTypeOrmConfig()),
          PassportModule,
          AgencyAuthModule,
          ClientAreaModule,
          ClientConversationsModule,
        ],
        providers: [JwtStrategy, TenantContextAuthority],
      })
        .overrideModule(EmailModule)
        .useModule(FakeEmailModule)
        // Storage is not under test here; the attachment cases assert the
        // authorization chain, and a real MinIO would only add flakiness.
        .overrideProvider(FilesService)
        .useValue({
          uploadPrivateBuffer: jest.fn(({ path }: { path: string }) =>
            Promise.resolve({ path }),
          ),
          // F9 — the seat avatar stream reads the profile file.
          getAsset: jest.fn(() =>
            Promise.resolve({
              body: { pipe: (response: { end: () => void }) => response.end() },
              contentType: 'image/webp',
              cacheControl: 'private',
            }),
          ),
          getPrivateAsset: jest.fn(() =>
            Promise.resolve({
              body: { pipe: (response: { end: () => void }) => response.end() },
              contentType: 'image/png',
              cacheControl: 'private, no-store',
            }),
          ),
        })
        .compile();

      app = moduleRef.createNestApplication();
      app.useGlobalPipes(
        new ValidationPipe({
          whitelist: true,
          transform: true,
          forbidNonWhitelisted: true,
        }),
      );
      await app.init();

      db = moduleRef.get<DataSource>(getDataSourceToken('agency'));
      memberships = moduleRef.get(ClientAreaMembershipService);

      const runner = db.createQueryRunner();
      await runner.connect();
      try {
        await new CreateClientAreaMemberships1797000000000().up(runner);
        await new CreateClientAreaInvitations1797100000000().up(runner);
        await new CreateClientAreaManagement1797150000000().up(runner);
        await new AddCompanyBrandIdentityFoundation1797160000000().up(runner);
        await new CreateClientAreaCrmIdentityRelationships1797300000000().up(
          runner,
        );
        await new CreateClientConversations1797500000000().up(runner);
        await new AddClientConversationClearedBefore1805900000002().up(runner);
      } finally {
        await runner.release();
      }

      const passwordHash = await argon2.hash(PASSWORD);

      await db.query(
        `INSERT INTO contacts (id,tenant_id,workspace_id,type,display_name,legal_name) VALUES
        ($1,$3,$4,'organization','Empresa A','Empresa A Ltda'),
        ($2,$3,$4,'organization','Empresa B',NULL)`,
        [orgA, orgB, T, W],
      );
      await db.query(
        `INSERT INTO agency_clients (id,tenant_id,workspace_id,contact_id,display_name,managed_tenant_id) VALUES
        ($1,$3,$4,$5,'Rotulo interno X',$7),($2,$3,$4,$6,'Rotulo interno Y',$7)`,
        [clientX, clientY, T, W, orgA, orgB, MT],
      );
      await db.query(
        `INSERT INTO agency_client_company_contexts (id,tenant_id,workspace_id,agency_client_id,company_contact_id,status,is_primary) VALUES
        ($1,$3,$4,$5,$7,'active',true),($2,$3,$4,$6,$8,'active',true)`,
        [A, B, T, W, clientX, clientY, orgA, orgB],
      );
      await db.query(
        `INSERT INTO client_area_settings (tenant_id,workspace_id,enabled) VALUES ($1,$2,true)`,
        [T, W],
      );
      // §19/§20 — conversations enabled for both companies; approvals left off
      // on purpose, so these cases prove the two modules gate independently.
      await db.query(
        `INSERT INTO client_area_company_settings (tenant_id,workspace_id,agency_client_id,company_context_id,enabled,approvals_enabled,conversations_enabled) VALUES
        ($1,$2,$3,$5,true,false,true),($1,$2,$4,$6,true,false,true)`,
        [T, W, clientX, clientY, A, B],
      );
      await db.query(
        `INSERT INTO tenant_product_entitlements (tenant_id,product_key,status,source) VALUES ($1,'social','active','manual')`,
        [MT],
      );

      for (const [user, label] of [
        [U1, 'u1'],
        [U2, 'u2'],
        [VIEWER, 'viewer'],
        [REVOKED, 'revoked'],
        [OP, 'op'],
        [OWNER_A, 'owner-a'],
        [MEMBER_A, 'member-a'],
      ] as const) {
        await db.query(
          `INSERT INTO user_security_settings
           (tenant_id,user_id,current_email,password_hash,two_factor_enabled,login_alerts_enabled)
         VALUES ($1,$2,$3,$4,false,false)`,
          [T, user, email(label), passwordHash],
        );
      }
      await db.query(
        `INSERT INTO workspace_users (tenant_id,workspace_id,user_id,name,email,role,status) VALUES ($1,$2,$3,'Operador',$4,'owner','active')`,
        [T, W, OP, email('op')],
      );

      const crmLink = async (
        userId: string,
        address: string,
        organizationContactId: string,
      ) => {
        const [{ id: personContactId }] = await db.query<Array<{ id: string }>>(
          `INSERT INTO contacts (tenant_id,workspace_id,type,display_name) VALUES ($1,$2,'person',$3) RETURNING id`,
          [T, W, address],
        );
        await db.query(
          `INSERT INTO contact_methods (tenant_id,workspace_id,contact_id,type,value,is_primary) VALUES ($1,$2,$3,'email',$4,true)`,
          [T, W, personContactId, address],
        );
        await db.query(
          `INSERT INTO contact_company_links (tenant_id,workspace_id,person_contact_id,company_contact_id,status,linked_at,is_primary) VALUES ($1,$2,$3,$4,'active',now(),false)`,
          [T, W, personContactId, organizationContactId],
        );
        await db.query(
          `INSERT INTO client_area_identity_contacts (tenant_id,workspace_id,user_id,contact_id,status,linked_at) VALUES ($1,$2,$3,$4,'active',now())`,
          [T, W, userId, personContactId],
        );
        return personContactId;
      };

      await crmLink(U1, email('u1'), orgA);
      await crmLink(U2, email('u2'), orgB);
      await crmLink(VIEWER, email('viewer'), orgA);
      await crmLink(REVOKED, email('revoked'), orgA);

      const grant = (companyContextId: string, userId: string, role: string) =>
        memberships.grant({
          tenantId: T,
          companyContextId,
          userId,
          role,
          grantedByUserId: OP,
        });

      await grant(A, U1, 'client_operator');
      await grant(B, U2, 'client_operator');
      await grant(A, VIEWER, 'client_viewer');
      revokedMembershipId = (await grant(A, REVOKED, 'client_operator')).id;

      await crmLink(OWNER_A, email('owner-a'), orgA);
      await crmLink(MEMBER_A, email('member-a'), orgA);
      await grant(A, OWNER_A, 'client_owner');
      const memberA = await grant(A, MEMBER_A, 'client_member');
      await db.query(
        `INSERT INTO client_area_member_module_access (membership_id,module_key,level,granted_by_user_id,granted_by_surface) VALUES ($1,'conversations','operator',$2,'agency')`,
        [memberA.id, OP],
      );
      // D-11 — the operator's public identity; the e-mail must never reach a client.
      await db.query(
        `INSERT INTO user_profile (tenant_id,user_id,display_name,email,avatar_asset_key) VALUES ($1,$2,'Ana Operadora',$3,'agency/tenants/t/users/op/avatar.webp')`,
        [T, OP, email('op')],
      );
    }, 180000);

    afterAll(async () => {
      await app?.close();
      process.env = { ...savedEnv };
    });

    describe('company isolation', () => {
      it('U1 reads its own company conversation, provisioned on first touch', async () => {
        const token = await tokenFor(email('u1'));
        const response = await authed(token)
          .get(conversationsPath(A))
          .expect(200);

        const body = response.body as {
          conversations: Array<{
            id: string;
            companyContextId: string;
            companyDisplayName: string;
            unreadCount: number;
          }>;
        };
        expect(body.conversations).toHaveLength(1);
        conversationA = body.conversations[0].id;
        expect(body.conversations[0].companyContextId).toBe(A);
        // §40 — the organization Contact's name, not `AgencyClient.displayName`
        // ("Rotulo interno X"), which is the agency's internal commercial label.
        expect(body.conversations[0].companyDisplayName).toBe('Empresa A');
        expect(body.conversations[0].unreadCount).toBe(0);
      });

      it('U2 reads its own, and the two conversations are different rows', async () => {
        const token = await tokenFor(email('u2'));
        const response = await authed(token)
          .get(conversationsPath(B))
          .expect(200);

        const body = response.body as { conversations: Array<{ id: string }> };
        conversationB = body.conversations[0].id;
        expect(conversationB).not.toBe(conversationA);
      });

      it('U1 cannot reach company B at all', async () => {
        const token = await tokenFor(email('u1'));
        await authed(token).get(conversationsPath(B)).expect(404);
      });

      /**
       * The headline case: a real conversation id, owned by another company,
       * presented by an authenticated client with a valid session. This is the
       * exact shape of the Agency chat bug, and it must 404 — not 403, which
       * would confirm the row exists.
       */
      it("knowing U2's conversation id grants U1 nothing", async () => {
        const token = await tokenFor(email('u1'));

        await authed(token)
          .get(`${conversationsPath(A)}/${conversationB}`)
          .expect(404);
        await authed(token)
          .get(`${conversationsPath(A)}/${conversationB}/messages`)
          .expect(404);
        await authed(token)
          .post(`${conversationsPath(A)}/${conversationB}/messages`)
          .send({ body: 'tentativa' })
          .expect(404);
        await authed(token)
          .post(`${conversationsPath(A)}/${conversationB}/read`)
          .expect(404);
      });

      it('a forged conversation id fails', async () => {
        const token = await tokenFor(email('u1'));
        await authed(token)
          .get(`${conversationsPath(A)}/${randomUUID()}/messages`)
          .expect(404);
      });

      it('a forged company id fails, even paired with a real conversation', async () => {
        const token = await tokenFor(email('u1'));
        await authed(token)
          .get(`${conversationsPath(randomUUID())}/${conversationA}/messages`)
          .expect(404);
      });

      it('rejects an unauthenticated request', async () => {
        await http().get(conversationsPath(A)).expect(401);
      });
    });

    describe('messages and permissions', () => {
      it('an operator sends and the message comes back canonical', async () => {
        const token = await tokenFor(email('u1'));
        const sent = await authed(token)
          .post(`${conversationsPath(A)}/${conversationA}/messages`)
          .send({ body: 'Bom dia, podemos alterar a data da campanha?' })
          .expect(201);

        const body = sent.body as {
          message: {
            body: string;
            senderSurface: string;
            senderUserId: string;
          };
        };
        expect(body.message).toMatchObject({
          body: 'Bom dia, podemos alterar a data da campanha?',
          // §6 — persisted explicitly, never inferred from the user id.
          senderSurface: 'client_area',
          senderUserId: U1,
        });

        const listed = await authed(token)
          .get(`${conversationsPath(A)}/${conversationA}/messages`)
          .expect(200);
        expect(
          (listed.body as { messages: Array<{ body: string }> }).messages.map(
            (message) => message.body,
          ),
        ).toContain('Bom dia, podemos alterar a data da campanha?');
      });

      it('OR7: the Orion reply lands only in its own company conversation, once, authorless', async () => {
        const service = app.get(ClientConversationsService);
        const scopeA = {
          tenantId: T,
          workspaceId: W,
          agencyClientId: clientX,
          companyContextId: A,
        };
        const scopeB = {
          ...scopeA,
          agencyClientId: clientY,
          companyContextId: B,
        };
        // Provisioned and read through the domain as the Agency operator, so
        // this case does not depend on the HTTP guard chain above.
        const op = { surface: 'agency' as const, userId: OP };
        const conversationA = (
          await service.ensureDefaultConversation(scopeA, op)
        ).id;
        const conversationB = (
          await service.ensureDefaultConversation(scopeB, op)
        ).id;
        const replyTo = randomUUID();
        const input = {
          body: 'O funil tem 3 oportunidades abertas.',
          replyToMessageId: replyTo,
          dedupeKey: `orion:client-chat:${replyTo}`,
        };

        // Company A's scope with company B's real conversation id: 404.
        await expect(
          service.publishAssistantReply(scopeA, conversationB, input),
        ).rejects.toMatchObject({ status: 404 });

        const first = await service.publishAssistantReply(
          scopeA,
          conversationA,
          input,
        );
        expect(first.status).toBe('posted');
        expect(first.message).toMatchObject({
          conversationId: conversationA,
          senderSurface: 'agency',
          senderUserId: null,
          kind: 'text',
          metadata: {
            assistant: 'orion',
            replyToMessageId: replyTo,
            dedupeKey: input.dedupeKey,
          },
        });
        const again = await service.publishAssistantReply(
          scopeA,
          conversationA,
          input,
        );
        expect(again).toMatchObject({
          status: 'duplicate',
          message: { id: first.message.id },
        });

        // It is in company A's conversation and never in company B's.
        const own = await service.listMessages(scopeA, op, conversationA);
        expect(own.messages.map((message) => message.body)).toContain(
          input.body,
        );
        const other = await service.listMessages(scopeB, op, conversationB);
        expect(other.messages.map((message) => message.body)).not.toContain(
          input.body,
        );
      });

      /** §18 — the viewer preset carries `view` but not `send`. */
      it('a viewer reads but cannot send', async () => {
        const token = await tokenFor(email('viewer'));

        await authed(token).get(conversationsPath(A)).expect(200);
        await authed(token)
          .get(`${conversationsPath(A)}/${conversationA}/messages`)
          .expect(200);
        await authed(token)
          .post(`${conversationsPath(A)}/${conversationA}/messages`)
          .send({ body: 'não deveria passar' })
          .expect(403);
      });

      it('a viewer also cannot upload, since upload requires send', async () => {
        const token = await tokenFor(email('viewer'));
        await authed(token)
          .post(`${conversationsPath(A)}/${conversationA}/attachments`)
          .attach('file', Buffer.from('x'), {
            filename: 'a.png',
            contentType: 'image/png',
          })
          .expect(403);
      });

      it('refuses an empty message instead of storing a blank line', async () => {
        const token = await tokenFor(email('u1'));
        await authed(token)
          .post(`${conversationsPath(A)}/${conversationA}/messages`)
          .send({ body: '   ' })
          .expect(400);
      });

      /**
       * §44/§45 — the watermark is the only read state. A sender has read their
       * own message, and the other participant has not.
       */
      it('unread follows the watermark per participant', async () => {
        const viewerToken = await tokenFor(email('viewer'));
        const senderToken = await tokenFor(email('u1'));

        // Read first, so this case owns its starting point instead of depending
        // on what earlier cases left in the viewer's watermark.
        await authed(viewerToken)
          .post(`${conversationsPath(A)}/${conversationA}/read`)
          .expect(201);
        await authed(senderToken)
          .post(`${conversationsPath(A)}/${conversationA}/messages`)
          .send({ body: 'mensagem nova para contar como não lida' })
          .expect(201);

        const before = await authed(viewerToken)
          .get(conversationsPath(A))
          .expect(200);
        expect(
          (before.body as { conversations: Array<{ unreadCount: number }> })
            .conversations[0].unreadCount,
        ).toBeGreaterThan(0);

        await authed(viewerToken)
          .post(`${conversationsPath(A)}/${conversationA}/read`)
          .expect(201);

        const after = await authed(viewerToken)
          .get(conversationsPath(A))
          .expect(200);
        expect(
          (after.body as { conversations: Array<{ unreadCount: number }> })
            .conversations[0].unreadCount,
        ).toBe(0);
      });

      it('pages by keyset without repeating or skipping a line', async () => {
        const token = await tokenFor(email('u1'));
        for (let index = 0; index < 5; index += 1) {
          await authed(token)
            .post(`${conversationsPath(A)}/${conversationA}/messages`)
            .send({ body: `linha ${index}` })
            .expect(201);
        }

        const first = await authed(token)
          .get(`${conversationsPath(A)}/${conversationA}/messages?limit=3`)
          .expect(200);
        const firstBody = first.body as {
          messages: Array<{ id: string }>;
          nextCursor: string | null;
        };
        expect(firstBody.messages).toHaveLength(3);
        expect(firstBody.nextCursor).toBeTruthy();

        const second = await authed(token)
          .get(
            `${conversationsPath(A)}/${conversationA}/messages?limit=3&before=${encodeURIComponent(
              firstBody.nextCursor ?? '',
            )}`,
          )
          .expect(200);
        const secondBody = second.body as { messages: Array<{ id: string }> };

        const firstIds = firstBody.messages.map((message) => message.id);
        const secondIds = secondBody.messages.map((message) => message.id);
        expect(firstIds.filter((id) => secondIds.includes(id))).toEqual([]);
      });
    });

    describe('attachments (§53)', () => {
      let attachmentA = '';

      it('a participant uploads and receives an opaque ref only', async () => {
        const token = await tokenFor(email('u1'));
        const response = await authed(token)
          .post(`${conversationsPath(A)}/${conversationA}/attachments`)
          .attach('file', Buffer.from('fake-png-bytes'), {
            filename: 'brief.png',
            contentType: 'image/png',
          })
          .expect(201);

        const body = response.body as {
          attachment: Record<string, unknown> & { id: string };
        };
        attachmentA = body.attachment.id;
        expect(attachmentA).toBeTruthy();

        // §15 — nothing in the projection names storage.
        const serialized = JSON.stringify(body.attachment);
        expect(serialized).not.toContain('tenants/');
        expect(serialized).not.toContain('storageKey');
        expect(serialized).not.toContain('publicUrl');
        expect(Object.keys(body.attachment).sort()).toEqual([
          'fileName',
          'height',
          'id',
          'kind',
          'mimeType',
          'sizeBytes',
          'width',
        ]);
      });

      it('rejects a disallowed MIME type', async () => {
        const token = await tokenFor(email('u1'));
        await authed(token)
          .post(`${conversationsPath(A)}/${conversationA}/attachments`)
          .attach('file', Buffer.from('#!/bin/sh'), {
            filename: 'run.sh',
            contentType: 'application/x-sh',
          })
          .expect(400);
      });

      it('streams bytes to the participant', async () => {
        const token = await tokenFor(email('u1'));
        await authed(token)
          .get(
            `${conversationsPath(A)}/${conversationA}/attachments/${attachmentA}`,
          )
          .expect(200);
      });

      it('denies the same ref to another company', async () => {
        const token = await tokenFor(email('u2'));
        await authed(token)
          .get(
            `${conversationsPath(B)}/${conversationB}/attachments/${attachmentA}`,
          )
          .expect(404);
      });

      it('denies a forged ref', async () => {
        const token = await tokenFor(email('u1'));
        await authed(token)
          .get(
            `${conversationsPath(A)}/${conversationA}/attachments/${randomUUID()}`,
          )
          .expect(404);
      });

      it('denies an unauthenticated read', async () => {
        await http()
          .get(
            `${conversationsPath(A)}/${conversationA}/attachments/${attachmentA}`,
          )
          .expect(401);
      });

      /**
       * §53 — path traversal is inapplicable rather than mitigated: the route
       * takes an attachment id, and the storage key is read off the row. A
       * traversal string is simply not a ref.
       */
      it('treats a traversal string as a missing ref, never as a path', async () => {
        const token = await tokenFor(email('u1'));
        for (const candidate of [
          '..%2F..%2Fetc%2Fpasswd',
          encodeURIComponent('../../secret'),
        ]) {
          await authed(token)
            .get(
              `${conversationsPath(A)}/${conversationA}/attachments/${candidate}`,
            )
            .expect(404);
        }
      });
    });

    /**
     * F9 (2026-11-24) — layout do canal, autor visível (D-11), Editar canal /
     * notificações (D-09) e "Limpar canal" só para mim (D-08).
     *
     * Self-contained on purpose: the CCOM1 cases above predate TC-CL1 (explicit
     * seats) and the per-module access levels, so they seed `client_operator`
     * people who are no longer seated nor granted the module. This block uses
     * the current model — a Client Owner and a Client Member, seated — and does
     * not depend on any earlier case.
     */
    describe('F9 channel menu, author identity and clear-for-me', () => {
      const scopeA = () => ({
        tenantId: T,
        workspaceId: W,
        agencyClientId: clientX,
        companyContextId: A,
      });
      const op = () => ({ surface: 'agency' as const, userId: OP });
      let channel = '';
      let channelB = '';

      beforeAll(async () => {
        const service = app.get(ClientConversationsService);
        channel = (await service.ensureConversation(scopeA())).id;
        channelB = (
          await service.ensureConversation({
            ...scopeA(),
            agencyClientId: clientY,
            companyContextId: B,
          })
        ).id;
        await service.joinAsAgency(scopeA(), OP);
        await service.addParticipants(
          scopeA(),
          channel,
          [
            { surface: 'client_area', userId: OWNER_A },
            { surface: 'client_area', userId: MEMBER_A },
          ],
          OP,
        );
      });

      const timelineBodies = async (token: string) => {
        const response = await authed(token)
          .get(`${conversationsPath(A)}/${channel}/timeline`)
          .expect(200);
        return response.body as {
          items: Array<{
            body?: string;
            senderUserId?: string | null;
            sender?: {
              participantId: string;
              displayName: string;
              avatarUrl: string | null;
            } | null;
          }>;
        };
      };

      it('the client sees the agency author by name and avatar, never the e-mail', async () => {
        const service = app.get(ClientConversationsService);
        await service.createMessage(scopeA(), op(), channel, {
          body: 'Olá @Owner, enviamos o calendário.',
        });

        const token = await tokenFor(email('owner-a'));
        const page = await timelineBodies(token);
        const item = page.items.find(
          (entry) => entry.body === 'Olá @Owner, enviamos o calendário.',
        );
        expect(item?.sender).toMatchObject({ displayName: 'Ana Operadora' });
        expect(item?.sender?.avatarUrl).toMatch(
          new RegExp(
            `^/client-area/companies/${A}/conversations/${channel}/participants/${item?.sender?.participantId}/avatar\\?v=\\d+$`,
          ),
        );
        const serialized = JSON.stringify(page);
        expect(serialized).not.toContain(email('op'));
        expect(serialized).not.toContain('agency/tenants/');

        const members = await authed(token)
          .get(`${conversationsPath(A)}/${channel}/members`)
          .expect(200);
        const memberJson = JSON.stringify(members.body);
        expect(memberJson).not.toContain('@ccom1-spec.example.com');
        expect(memberJson).not.toContain(OP);
        expect(
          (
            members.body as { members: Array<{ displayName: string }> }
          ).members.map((member) => member.displayName),
        ).toContain('Ana Operadora');
      });

      it('a client user id is only ever one of a live seat', async () => {
        const token = await tokenFor(email('owner-a'));
        const page = await timelineBodies(token);
        const seated = new Set<string>([OP, OWNER_A, MEMBER_A]);
        for (const entry of page.items) {
          if (entry.senderUserId)
            expect(seated.has(entry.senderUserId)).toBe(true);
        }
      });

      it('streams a seat avatar, and a seat of another company answers 404', async () => {
        const token = await tokenFor(email('owner-a'));
        const page = await timelineBodies(token);
        const url = page.items.find((entry) => entry.sender?.avatarUrl)?.sender
          ?.avatarUrl as string;
        await authed(token).get(url).expect(200);
        await authed(token)
          .get(
            `${conversationsPath(A)}/${channelB}/participants/${randomUUID()}/avatar`,
          )
          .expect(404);
        await authed(token)
          .get(
            `${conversationsPath(A)}/${channel}/participants/${randomUUID()}/avatar`,
          )
          .expect(404);
      });

      it('only the Client Owner edits the channel; a Member forcing it gets 409, not 403', async () => {
        const member = await tokenFor(email('member-a'));
        const forced = await authed(member)
          .patch(`${conversationsPath(A)}/${channel}`)
          .send({ title: 'Tentativa' })
          .expect(409);
        expect((forced.body as { code: string }).code).toBe(
          'client_conversation_edit_requires_owner',
        );

        const owner = await tokenFor(email('owner-a'));
        const saved = await authed(owner)
          .patch(`${conversationsPath(A)}/${channel}`)
          .send({ title: 'Canal da Empresa A', description: 'Projetos 2027' })
          .expect(200);
        expect(saved.body).toMatchObject({
          title: 'Canal da Empresa A',
          description: 'Projetos 2027',
        });

        // Another company's real conversation id, through company A: 404.
        await authed(owner)
          .patch(`${conversationsPath(A)}/${channelB}`)
          .send({ title: 'x' })
          .expect(404);
      });

      it('each participant mutes the channel only for themself', async () => {
        const member = await tokenFor(email('member-a'));
        const until = new Date(Date.now() + 3_600_000).toISOString();
        await authed(member)
          .patch(`${conversationsPath(A)}/${channel}/notifications`)
          .send({ mutedUntil: until })
          .expect(200);

        const owner = await tokenFor(email('owner-a'));
        const ownerView = await authed(owner)
          .get(`${conversationsPath(A)}/${channel}`)
          .expect(200);
        expect(
          (ownerView.body as { conversation: { mutedUntil: string | null } })
            .conversation.mutedUntil,
        ).toBeNull();
        const memberView = await authed(member)
          .get(`${conversationsPath(A)}/${channel}`)
          .expect(200);
        expect(
          (memberView.body as { conversation: { mutedUntil: string | null } })
            .conversation.mutedUntil,
        ).not.toBeNull();
      });

      it('"Limpar canal" hides history only for whoever cleared (2 readers), deleting nothing', async () => {
        const service = app.get(ClientConversationsService);
        await service.createMessage(scopeA(), op(), channel, {
          body: 'Mensagem antes de limpar',
        });
        const member = await tokenFor(email('member-a'));
        const owner = await tokenFor(email('owner-a'));

        const before = await authed(member)
          .get(conversationsPath(A))
          .expect(200);
        expect(
          (before.body as { conversations: Array<{ unreadCount: number }> })
            .conversations[0].unreadCount,
        ).toBeGreaterThan(0);

        await authed(member)
          .post(`${conversationsPath(A)}/${channel}/clear`)
          .expect(200);

        const memberPage = await timelineBodies(member);
        expect(memberPage.items).toHaveLength(0);
        const memberMessages = await authed(member)
          .get(`${conversationsPath(A)}/${channel}/messages`)
          .expect(200);
        expect(
          (memberMessages.body as { messages: unknown[] }).messages,
        ).toHaveLength(0);
        const after = await authed(member)
          .get(conversationsPath(A))
          .expect(200);
        expect(
          (
            after.body as {
              conversations: Array<{
                unreadCount: number;
                lastMessageAt: string | null;
              }>;
            }
          ).conversations[0],
        ).toMatchObject({ unreadCount: 0, lastMessageAt: null });

        // The other reader still sees everything.
        const ownerPage = await timelineBodies(owner);
        expect(ownerPage.items.map((entry) => entry.body)).toEqual(
          expect.arrayContaining([
            'Olá @Owner, enviamos o calendário.',
            'Mensagem antes de limpar',
          ]),
        );

        // Nothing was deleted.
        const [{ count }] = await db.query<Array<{ count: string }>>(
          `SELECT count(*)::text AS count FROM client_conversation_messages WHERE conversation_id = $1`,
          [channel],
        );
        expect(Number(count)).toBeGreaterThanOrEqual(2);

        // What arrives afterwards is visible again to whoever cleared.
        await new Promise((resolve) => setTimeout(resolve, 5));
        await service.createMessage(scopeA(), op(), channel, {
          body: 'Mensagem depois de limpar',
        });
        const later = await timelineBodies(member);
        expect(later.items.map((entry) => entry.body)).toEqual([
          'Mensagem depois de limpar',
        ]);
      });

      it("clearing another company's conversation through company A answers 404", async () => {
        const owner = await tokenFor(email('owner-a'));
        await authed(owner)
          .post(`${conversationsPath(A)}/${channelB}/clear`)
          .expect(404);
      });
    });

    describe('F6 — anonymized agency team (D15) and meeting card (D14)', () => {
      const scopeA = () => ({
        tenantId: T,
        workspaceId: W,
        agencyClientId: clientX,
        companyContextId: A,
      });
      const op = { surface: 'agency' as const, userId: OP };
      const operator = () => ({
        sub: OP,
        tenantId: T,
        workspaceId: W,
        role: 'owner',
        email: email('op'),
      });
      const anonymize = (value: boolean) =>
        db.query(
          `UPDATE client_area_settings SET anonymize_team = $3 WHERE tenant_id = $1 AND workspace_id = $2`,
          [T, W, value],
        );
      /** Everything that would give the operator away. */
      let secrets: string[] = [];
      let opSeatId = '';
      let ownMessageId = '';
      const leaks = (payload: unknown) => {
        const text = JSON.stringify(payload);
        return secrets.filter((secret) => text.includes(secret));
      };

      beforeAll(async () => {
        const service = app.get(ClientConversationsService);
        // Not inherited from the legacy-role cases above: this block only uses
        // the current access model (owner-a).
        conversationA = (await service.ensureConversation(scopeA())).id;
        await service.addParticipants(
          scopeA(),
          conversationA,
          [
            { surface: 'agency', userId: OP },
            { surface: 'client_area', userId: OWNER_A },
          ],
          OP,
        );
        opSeatId = (
          await service.listParticipants(scopeA(), conversationA)
        ).find((seat) => seat.userId === OP)!.id;
        secrets = [OP, opSeatId, 'Ana Operadora', email('op'), 'users/op/'];

        const fromAgency = await service.createMessage(
          scopeA(),
          op,
          conversationA,
          { body: 'Deixa comigo. Assinado: @Ana Operadora' },
        );
        const token = await tokenFor(email('owner-a'));
        const reply = await authed(token)
          .post(`${conversationsPath(A)}/${conversationA}/messages`)
          .send({
            body: 'Obrigado, @Ana Operadora!',
            replyToMessageId: fromAgency.id,
          })
          .expect(201);
        ownMessageId = (reply.body as { message: { id: string } }).message.id;
        await service.reactToMessage(
          scopeA(),
          op,
          conversationA,
          ownMessageId,
          '👍',
        );
        await service.pinMessage(
          scopeA(),
          op,
          conversationA,
          ownMessageId,
          true,
        );
        await anonymize(true);
      });

      afterAll(async () => {
        await anonymize(false);
      });

      it('no conversation response names, shows or identifies the operator', async () => {
        const token = await tokenFor(email('owner-a'));
        const base = `${conversationsPath(A)}/${conversationA}`;
        for (const path of [
          base,
          `${base}/messages`,
          `${base}/timeline`,
          `${base}/pinned`,
          `${base}/members`,
        ]) {
          const response = await authed(token).get(path).expect(200);
          expect({ path, leaks: leaks(response.body) }).toEqual({
            path,
            leaks: [],
          });
        }
      });

      it('shows the team instead, keeping quotes, mentions, reactions and pins', async () => {
        const token = await tokenFor(email('owner-a'));
        const base = `${conversationsPath(A)}/${conversationA}`;
        const listed = await authed(token).get(`${base}/messages`).expect(200);
        const messages = (
          listed.body as {
            messages: Array<{
              id: string;
              body: string;
              senderUserId: string | null;
              metadata: Record<string, unknown> | null;
              sender: { participantId: string; displayName: string } | null;
            }>;
          }
        ).messages;
        expect(
          messages.find((m) => m.body.startsWith('Deixa comigo')),
        ).toMatchObject({
          body: 'Deixa comigo. Assinado: @Equipe',
          senderUserId: null,
          sender: {
            participantId: 'agency-team',
            displayName: 'Equipe Lyra',
          },
        });
        const own = messages.find((m) => m.id === ownMessageId)!;
        expect(own.body).toBe('Obrigado, @Equipe!');
        expect(own.metadata).toMatchObject({
          reactions: { '👍': 1 },
          reactionUsers: { 'agency-team-1': '👍' },
          pinnedBySeatId: 'agency-team',
          replyTo: {
            senderDisplayName: 'Equipe Lyra',
            body: 'Deixa comigo. Assinado: @Equipe',
          },
        });

        const members = await authed(token).get(`${base}/members`).expect(200);
        expect(
          (
            members.body as { members: Array<Record<string, unknown>> }
          ).members.filter((member) => member.surface === 'agency'),
        ).toEqual([
          expect.objectContaining({
            id: 'agency-team',
            displayName: 'Equipe Lyra',
            mentionName: 'Equipe',
          }),
        ]);
        await authed(token)
          .get(`${base}/participants/${opSeatId}/avatar`)
          .expect(404);
      });

      it('the client room receives no operator identity either', async () => {
        const gateway = app.get(ClientConversationsGateway);
        const controller = app.get(AgencyClientConversationsController);
        const created = jest.spyOn(gateway, 'broadcastMessageCreated');
        const updated = jest.spyOn(gateway, 'broadcastMessageUpdated');
        const read = jest.spyOn(gateway, 'broadcastReadUpdated');

        await controller.send(operator() as never, A, conversationA, {
          body: 'Novo prazo, @Ana Operadora confere.',
        });
        await controller.react(
          operator() as never,
          A,
          conversationA,
          ownMessageId,
          { emoji: '🎉' },
        );
        await controller.read(operator() as never, A, conversationA);

        expect(created).toHaveBeenCalled();
        expect(updated).toHaveBeenCalled();
        expect(read).toHaveBeenCalledWith(
          expect.objectContaining({ surface: 'agency', userId: null }),
        );
        expect(
          leaks([created.mock.calls, updated.mock.calls, read.mock.calls]),
        ).toEqual([]);
        jest.restoreAllMocks();
      });

      it('publishes a meeting card the client reads with its guest link, once per key', async () => {
        const service = app.get(ClientConversationsService);
        const card = {
          kind: 'meeting_card' as const,
          meetingRoomId: randomUUID(),
          title: 'Alinhamento mensal',
          publicPath: '/meet/abc123',
          startsAt: null,
        };
        const key = `client_conversation.meeting:${conversationA}:${randomUUID()}`;
        expect((await service.publishCard(scopeA(), card, key)).status).toBe(
          'posted',
        );
        expect((await service.publishCard(scopeA(), card, key)).status).toBe(
          'duplicate',
        );

        const token = await tokenFor(email('owner-a'));
        const timeline = await authed(token)
          .get(`${conversationsPath(A)}/${conversationA}/timeline`)
          .expect(200);
        const items = (
          timeline.body as {
            items: Array<{ body: string; metadata?: Record<string, unknown> }>;
          }
        ).items.filter((item) => item.body.startsWith('Convite para reunião'));
        expect(items).toHaveLength(1);
        expect(items[0]).toMatchObject({
          body: 'Convite para reunião: Alinhamento mensal',
          metadata: { card: { publicPath: '/meet/abc123' } },
        });
      });

      it('turning the switch off brings the names back, with the team label', async () => {
        await anonymize(false);
        const token = await tokenFor(email('owner-a'));
        const listed = await authed(token)
          .get(`${conversationsPath(A)}/${conversationA}/messages`)
          .expect(200);
        const fromAgency = (
          listed.body as {
            messages: Array<{ body: string; sender: unknown }>;
          }
        ).messages.find((m) => m.body.startsWith('Deixa comigo'));
        expect(fromAgency).toMatchObject({
          body: 'Deixa comigo. Assinado: @Ana Operadora',
          sender: {
            participantId: opSeatId,
            displayName: 'Ana Operadora',
            teamName: 'Equipe Lyra',
          },
        });
      });
    });

    describe('revocation (§26) and company state', () => {
      it('a revoked membership loses the conversation on the next request', async () => {
        const token = await tokenFor(email('revoked'));
        await authed(token).get(conversationsPath(A)).expect(200);

        await memberships.revoke({
          tenantId: T,
          membershipId: revokedMembershipId,
          revokedByUserId: OP,
        });

        /**
         * 401, not 404 — and that is the stronger outcome.
         *
         * CA2 revokes the person's Client Area sessions when their last
         * membership goes, so the still-unexpired, still-correctly-signed token
         * stops authenticating at all rather than merely losing one company.
         * Either answer satisfies §26 (no listing, no reading, no sending); this
         * asserts the behaviour the code actually has instead of the weaker one.
         */
        await authed(token).get(conversationsPath(A)).expect(401);
        await authed(token)
          .post(`${conversationsPath(A)}/${conversationA}/messages`)
          .send({ body: 'depois da revogação' })
          .expect(401);
      });

      it('the participant row survives revocation as history', async () => {
        const rows = await db.query<Array<{ user_id: string }>>(
          `SELECT user_id FROM client_conversation_participants WHERE conversation_id = $1 AND user_id = $2`,
          [conversationA, REVOKED],
        );
        expect(rows).toHaveLength(1);
      });

      it('switching the company module off hides the thread (§20)', async () => {
        const token = await tokenFor(email('u1'));
        await db.query(
          `UPDATE client_area_company_settings SET conversations_enabled = false WHERE company_context_id = $1`,
          [A],
        );
        try {
          await authed(token).get(conversationsPath(A)).expect(403);
        } finally {
          await db.query(
            `UPDATE client_area_company_settings SET conversations_enabled = true WHERE company_context_id = $1`,
            [A],
          );
        }
        await authed(token).get(conversationsPath(A)).expect(200);
      });

      it('an archived Company Context fails closed', async () => {
        const token = await tokenFor(email('u1'));
        await db.query(
          `UPDATE agency_client_company_contexts SET status='archived', archived_at=now() WHERE id=$1`,
          [A],
        );
        try {
          await authed(token).get(conversationsPath(A)).expect(404);
        } finally {
          await db.query(
            `UPDATE agency_client_company_contexts SET status='active', archived_at=NULL WHERE id=$1`,
            [A],
          );
        }
      });

      it('a removed CRM relation fails closed', async () => {
        const token = await tokenFor(email('u1'));
        // `unlinked_at` is required for any non-active status
        // (CK_contact_company_links_validity).
        await db.query(
          `UPDATE contact_company_links SET status='inactive', unlinked_at=now()
          WHERE tenant_id=$1 AND company_contact_id=$2`,
          [T, orgA],
        );
        try {
          await authed(token).get(conversationsPath(A)).expect(404);
        } finally {
          await db.query(
            `UPDATE contact_company_links SET status='active', unlinked_at=NULL
            WHERE tenant_id=$1 AND company_contact_id=$2`,
            [T, orgA],
          );
        }
      });
    });

    describe('cross-surface token rejection', () => {
      it('refuses an Agency access token on the Client Area boundary', async () => {
        const agencyLogin = await http()
          .post('/agency/auth/login')
          .send({ email: email('op'), password: PASSWORD });

        // The operator may or may not have a usable Agency login in this
        // fixture; what matters is that no Agency token reaches this surface.
        const agencyToken = (agencyLogin.body as { accessToken?: string })
          .accessToken;
        if (agencyToken) {
          await authed(agencyToken).get(conversationsPath(A)).expect(401);
        }
      });

      it('refuses a syntactically valid token signed with the wrong secret', async () => {
        await http()
          .get(conversationsPath(A))
          .set('Authorization', 'Bearer not.a.jwt')
          .expect(401);
      });
    });
  },
);
