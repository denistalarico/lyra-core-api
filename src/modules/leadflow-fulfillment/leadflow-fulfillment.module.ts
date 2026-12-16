import { Module } from '@nestjs/common';
import { CompanyProductsModule } from '../../common/company-products/company-products.module';
import { CrmModule } from '../crm/crm.module';
import { LeadFlowAutomationsModule } from '../leadflow-automations/leadflow-automations.module';
import { PermissionsModule } from '../permissions';
import { LeadFlowFulfillmentNotificationController } from './leadflow-fulfillment-notification.controller';
import { LeadFlowFulfillmentReplyAccessService } from './leadflow-fulfillment-reply-access.service';

/**
 * The person's side of the order/reservation notices. Apart from Automations
 * because it is exposed to the Client Area and no automation route is.
 */
@Module({
  imports: [
    CompanyProductsModule,
    PermissionsModule,
    CrmModule,
    LeadFlowAutomationsModule,
  ],
  controllers: [LeadFlowFulfillmentNotificationController],
  providers: [LeadFlowFulfillmentReplyAccessService],
})
export class LeadFlowFulfillmentModule {}
