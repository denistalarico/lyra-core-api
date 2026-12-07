import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { findSecretPaths } from '../../../common/security/secret-fields';
import { UpdateFinanceFiscalProfileDto } from '../dto';
import { FinanceFiscalProfile } from '../entities';
import { FinanceRequestContext } from './finance-context';

@Injectable()
export class FinanceFiscalService {
  constructor(
    @InjectRepository(FinanceFiscalProfile, 'agency')
    private readonly fiscalProfilesRepo: Repository<FinanceFiscalProfile>,
  ) {}

  async getProfile(ctx: FinanceRequestContext) {
    return this.findOrCreateProfile(ctx);
  }

  async updateProfile(
    ctx: FinanceRequestContext,
    dto: UpdateFinanceFiscalProfileDto,
  ) {
    const scope = { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId };
    // F0.5-A (SEC-F8): free configuration is clear jsonb; refuse secrets.
    const secrets = [
      ...findSecretPaths(dto.providerConfig, 'providerConfig'),
      ...findSecretPaths(dto.metadata, 'metadata'),
    ];
    if (secrets.length)
      throw new BadRequestException(
        `Credenciais e certificados não podem ser gravados em configuração livre (${secrets.slice(0, 5).join(', ')}).`,
      );
    await this.fiscalProfilesRepo.upsert(
      {
        ...scope,
        ...dto,
        fiscalCountry: dto.fiscalCountry?.toUpperCase(),
        metadata: (dto.metadata ?? undefined) as never,
        providerConfig: (dto.providerConfig ?? undefined) as never,
      },
      ['tenantId', 'workspaceId'],
    );
    return this.fiscalProfilesRepo.findOneByOrFail(scope);
  }

  private async findOrCreateProfile(ctx: FinanceRequestContext) {
    const scope = { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId };
    const profile = await this.fiscalProfilesRepo.findOneBy(scope);
    if (profile) return profile;

    await this.fiscalProfilesRepo.createQueryBuilder().insert().values(scope)
      .orIgnore().execute();
    return this.fiscalProfilesRepo.findOneByOrFail(scope);
  }
}
