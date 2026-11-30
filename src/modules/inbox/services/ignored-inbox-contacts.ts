import { IsNull, type EntityManager } from 'typeorm';
import { InboxSettingsEntity } from '../entities/inbox-settings.entity';

export const ignoredInboxPhoneChannels = ['whatsapp', 'sms'] as const;
type IgnoredInboxPhoneChannel = (typeof ignoredInboxPhoneChannels)[number];
type IgnoredInboxContactChannel =
  | IgnoredInboxPhoneChannel
  | 'instagram'
  | 'facebook_messenger';

export type IgnoredInboxContact = {
  key: string;
  channel: IgnoredInboxContactChannel;
  label: string;
};

export function identifyIgnoredInboxContact(
  channel: string,
  externalThreadId: string | null,
  label?: string | null,
): IgnoredInboxContact | null {
  const identity = typeof externalThreadId === 'string' ? externalThreadId.trim() : '';
  if (!identity) return null;
  if (channel === 'whatsapp' || channel === 'sms') {
    if (!/^\+?[0-9(). -]+$/.test(identity)) return null;
    const digits = identity.replace(/\D/g, '');
    return /^[1-9][0-9]{6,14}$/.test(digits)
      ? { key: `${channel}:${digits}`, channel, label: `+${digits}` }
      : null;
  }
  if (channel !== 'instagram' && channel !== 'facebook_messenger') return null;
  const [type, accountId, senderId, ...rest] = identity.split(':');
  if (type !== channel || !accountId || !senderId || rest.length) return null;
  return { key: identity, channel, label: label?.trim() || senderId };
}

export class IgnoredInboxContactError extends Error {}

export async function readIgnoredInboxContacts(
  manager: EntityManager,
  scope: Pick<
    InboxSettingsEntity,
    'tenantId' | 'workspaceId' | 'agencyClientId' | 'companyContextId' | 'scopeKind'
  >,
): Promise<Record<string, IgnoredInboxContact>> {
  const settings = await manager.getRepository(InboxSettingsEntity).findOne({
    select: { ignoredContacts: true },
    where: {
      tenantId: scope.tenantId,
      workspaceId: scope.workspaceId,
      agencyClientId: scope.agencyClientId ?? IsNull(),
      companyContextId: scope.companyContextId ?? IsNull(),
      scopeKind: scope.scopeKind,
    },
  });
  return settings?.ignoredContacts ?? {};
}
