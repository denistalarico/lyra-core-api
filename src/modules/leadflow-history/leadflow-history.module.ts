import { Module } from '@nestjs/common';
import { CompanyProductsModule } from '../../common/company-products/company-products.module';
import { ContactRelationshipResolver } from '../inbox/services/contact-relationship.resolver';
import { PermissionsModule } from '../permissions';
import { ContactRelationshipProfileService } from './contact-relationship-profile.service';
import { LeadFlowHistoryController } from './leadflow-history.controller';

/** Reads only, over the `agency` connection; exported for the agent runtime. */
@Module({
  imports: [CompanyProductsModule, PermissionsModule],
  controllers: [LeadFlowHistoryController],
  providers: [ContactRelationshipProfileService, ContactRelationshipResolver],
  exports: [ContactRelationshipProfileService],
})
export class LeadFlowHistoryModule {}
