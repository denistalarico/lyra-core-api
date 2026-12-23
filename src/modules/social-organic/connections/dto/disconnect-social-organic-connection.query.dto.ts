import { IsIn, IsOptional } from 'class-validator';
import {
  SOCIAL_ORGANIC_DISCONNECT_PUBLICATION_MODES,
  type SocialOrganicDisconnectPublicationMode,
} from '../social-organic-connection.service';

/**
 * What to do with the future publications of the disconnected assets.
 * Absent means `preserve`: cancelling is never implied.
 */
export class DisconnectSocialOrganicConnectionQueryDto {
  @IsOptional()
  @IsIn(SOCIAL_ORGANIC_DISCONNECT_PUBLICATION_MODES as unknown as string[])
  scheduledPublications?: SocialOrganicDisconnectPublicationMode;
}
