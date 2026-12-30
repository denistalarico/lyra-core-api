import {
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectDataSource } from '@nestjs/typeorm';
import { DataSource } from 'typeorm';
import type { AuthenticatedRequest } from '../auth/types/authenticated-request.type';
import type { ClientAreaContext } from '../client-area/client-area.types';
import { InboxConversationEntity } from '../inbox/entities/inbox-conversation.entity';
import { PlatformPermissionService } from '../permissions';
import { PermissionScopeEvaluatorService } from '../permissions/services/permission-scope-evaluator.service';

/** The route whose rule decides who may write to a conversation. */
const REPLY_ROUTE = '/inbox/channels/whatsapp/send-text';

/**
 * Whether this person could type a message in the conversation through the
 * Inbox: the same permission and the same record scope, on both surfaces.
 */
@Injectable()
export class LeadFlowFulfillmentReplyAccessService {
  constructor(
    private readonly permissions: PlatformPermissionService,
    private readonly scopes: PermissionScopeEvaluatorService,
    @InjectDataSource('agency') private readonly dataSource: DataSource,
  ) {}

  /**
   * Whether this person may open a new conversation: the reply level of the
   * Inbox, before there is any thread to check record scope against.
   */
  async canStartConversation(
    request: AuthenticatedRequest & { clientAreaContext?: ClientAreaContext },
  ): Promise<boolean> {
    const { user } = request;
    if (user.surface === 'client_area') {
      const inbox = request.clientAreaContext?.memberAccess?.leadflow_inbox;
      return Boolean(inbox?.available && inbox.level !== 'viewer');
    }
    try {
      await this.permissions.assertAny(
        {
          tenantId: user.tenantId,
          workspaceId: user.workspaceId,
          userId: user.sub,
          role: user.role,
        },
        ['leadflow.inbox.conversation.reply.client'],
        {
          method: 'POST',
          routePath: '/inbox/conversations',
          params: {},
          query: {},
          body: {},
        },
      );
      return true;
    } catch (error) {
      if (error instanceof ForbiddenException) return false;
      throw error;
    }
  }

  async canReply(
    request: AuthenticatedRequest & { clientAreaContext?: ClientAreaContext },
    conversationId: string,
  ): Promise<boolean> {
    const { user } = request;
    const conversation = await this.dataSource
      .getRepository(InboxConversationEntity)
      .findOne({
        where: {
          id: conversationId,
          tenantId: user.tenantId,
          workspaceId: user.workspaceId,
        },
      });
    if (!conversation) return false;

    const scopeRequest = {
      method: 'POST',
      routePath: REPLY_ROUTE,
      params: {},
      query: {},
      body: {
        conversationId,
        channelId: conversation.channelId,
        to: conversation.externalThreadId,
      },
    };
    try {
      if (user.surface === 'client_area') {
        const context = request.clientAreaContext;
        const inbox = context?.memberAccess?.leadflow_inbox;
        if (!context || !inbox?.available || inbox.level === 'viewer') {
          return false;
        }
        await this.scopes.assertClientAreaScope(
          context,
          'leadflow_inbox',
          'leadflow.inbox.conversation.reply.client',
          scopeRequest,
          inbox.level === 'operator',
        );
      } else {
        await this.permissions.assertAny(
          {
            tenantId: user.tenantId,
            workspaceId: user.workspaceId,
            userId: user.sub,
            role: user.role,
          },
          [
            'leadflow.inbox.conversation.reply.assigned',
            'leadflow.inbox.conversation.reply.client',
          ],
          scopeRequest,
        );
      }
      return true;
    } catch (error) {
      if (
        error instanceof ForbiddenException ||
        error instanceof NotFoundException
      ) {
        return false;
      }
      throw error;
    }
  }
}
