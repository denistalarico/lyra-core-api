import { Module } from '@nestjs/common';
import { CompanyProductsModule } from '../../common/company-products/company-products.module';
import { CrmModule } from '../crm/crm.module';
import { InboxModule } from '../inbox/inbox.module';
import { LeadFlowAutomationsModule } from '../leadflow-automations/leadflow-automations.module';
import { PermissionsModule } from '../permissions';
import { LeadFlowFirstContactController } from './leadflow-first-contact.controller';
import { LeadFlowFirstContactService } from './leadflow-first-contact.service';
import { LeadFlowFulfillmentNotificationController } from './leadflow-fulfillment-notification.controller';
import { LeadFlowFulfillmentReplyAccessService } from './leadflow-fulfillment-reply-access.service';

/**
 * The person's side of the messages a card sends: order/reservation notices and
 * the first contact of a form lead. Apart from Automations because it is exposed
 * to the Client Area and no automation route is.
 */
@Module({
  imports: [
    CompanyProductsModule,
    PermissionsModule,
    CrmModule,
    LeadFlowAutomationsModule,
    InboxModule,
  ],
  controllers: [
    LeadFlowFulfillmentNotificationController,
    LeadFlowFirstContactController,
  ],
  providers: [
    LeadFlowFulfillmentReplyAccessService,
    LeadFlowFirstContactService,
  ],
})
export class LeadFlowFulfillmentModule {}
