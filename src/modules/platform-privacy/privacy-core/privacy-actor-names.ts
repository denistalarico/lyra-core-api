// PRIV-03 — who recorded a privacy decision, as a person reads it.
//
// The history and the overview show the responsible person by display name
// only (`agency_user_profiles.display_name`, the profile both the Agency and
// the Client Area share — same source as `ActorDirectoryService`). The user id,
// e-mail and any other identifier never leave the server (data minimisation).
// A name that cannot be resolved is `null`; the UI then says "Usuário".

import { In, type EntityManager } from 'typeorm';
import { AgencyUserProfileEntity } from '../../agency/entities/agency-settings.entities';

export type PrivacyActorNameResolver = (
  userIds: readonly (string | null | undefined)[],
) => Promise<Record<string, string>>;

export function privacyActorNameResolver(
  manager: Pick<EntityManager, 'getRepository'>,
  tenantId: string,
): PrivacyActorNameResolver {
  return async (userIds) => {
    const ids = [...new Set(userIds.filter((id): id is string => Boolean(id)))];
    if (!ids.length) return {};
    try {
      const profiles = await manager
        .getRepository(AgencyUserProfileEntity)
        .find({ where: { tenantId, userId: In(ids) } });
      return Object.fromEntries(
        profiles
          .map((profile) => [profile.userId, profile.displayName?.trim()])
          .filter((entry): entry is [string, string] => Boolean(entry[1])),
      );
    } catch {
      // A missing name never fails a privacy read.
      return {};
    }
  };
}
