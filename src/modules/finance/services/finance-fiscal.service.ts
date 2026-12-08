import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  normalizeCnae,
  requireOfficialCnae,
} from '../../../common/cnae/cnae-catalog';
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
    const { cnae, secondaryCnaes, ...settings } = dto;
    if (cnae === undefined && secondaryCnaes === undefined)
      return this.saveProfile(this.fiscalProfilesRepo, scope, settings);

    return this.fiscalProfilesRepo.manager.transaction(async (manager) => {
      const repo = manager.getRepository(FinanceFiscalProfile);
      const options = {
        where: scope,
        lock: { mode: 'pessimistic_write' as const },
      };
      let current = await repo.findOne(options);
      if (!current) {
        await this.insertProfileIfMissing(repo, scope);
        current = await repo.findOneOrFail(options);
      }

      const existingMain = current.cnae ?? null;
      const existingSecondary = current.secondaryCnaes ?? [];
      const identity = (code: string) => normalizeCnae(code) ?? code;
      let nextMain: string | null | undefined;
      let nextSecondary: string[] | undefined;
      if (cnae !== undefined && cnae !== existingMain) {
        if (cnae === null) nextMain = null;
        else if (
          existingMain === null ||
          identity(cnae) !== identity(existingMain)
        ) {
          nextMain = requireOfficialCnae(cnae);
        }
      }

      if (secondaryCnaes !== undefined) {
        if (!Array.isArray(secondaryCnaes))
          throw new BadRequestException(
            'Informe uma lista de CNAEs secundários.',
          );

        const existingByCode = new Map(
          existingSecondary.map((code) => [identity(code), code]),
        );
        const normalized = secondaryCnaes.map((code) =>
          existingSecondary.includes(code)
            ? code
            : (existingByCode.get(identity(code)) ?? requireOfficialCnae(code)),
        );
        if (
          normalized.length !== existingSecondary.length ||
          normalized.some((code, index) => code !== existingSecondary[index])
        ) {
          nextSecondary = normalized;
        }
      }

      if (nextMain !== undefined || nextSecondary !== undefined) {
        const main = nextMain === undefined ? existingMain : nextMain;
        const secondary = (nextSecondary ?? existingSecondary).map(identity);
        if (
          new Set(secondary).size !== secondary.length ||
          (main && secondary.includes(identity(main)))
        ) {
          throw new BadRequestException(
            'O CNAE principal e os secundários devem ser distintos.',
          );
        }
      }

      return this.saveProfile(repo, scope, {
        ...settings,
        cnae: nextMain,
        secondaryCnaes: nextSecondary,
      });
    });
  }

  private async saveProfile(
    repo: Repository<FinanceFiscalProfile>,
    scope: Pick<FinanceRequestContext, 'tenantId' | 'workspaceId'>,
    dto: UpdateFinanceFiscalProfileDto,
  ) {
    await repo.upsert(
      {
        ...scope,
        ...dto,
        fiscalCountry: dto.fiscalCountry?.toUpperCase(),
        metadata: (dto.metadata ?? undefined) as never,
        providerConfig: (dto.providerConfig ?? undefined) as never,
      },
      ['tenantId', 'workspaceId'],
    );
    return repo.findOneByOrFail(scope);
  }

  private async findOrCreateProfile(ctx: FinanceRequestContext) {
    const scope = { tenantId: ctx.tenantId, workspaceId: ctx.workspaceId };
    const profile = await this.fiscalProfilesRepo.findOneBy(scope);
    if (profile) return profile;

    await this.insertProfileIfMissing(this.fiscalProfilesRepo, scope);
    return this.fiscalProfilesRepo.findOneByOrFail(scope);
  }

  private async insertProfileIfMissing(
    repo: Repository<FinanceFiscalProfile>,
    scope: Pick<FinanceRequestContext, 'tenantId' | 'workspaceId'>,
  ) {
    await repo.createQueryBuilder().insert().values(scope).orIgnore().execute();
  }
}
