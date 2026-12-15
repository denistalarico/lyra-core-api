import { BadRequestException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';
import { resolveCompanyAwareScope } from '../../common/context/company-aware-scope';
import type { RequestContext } from '../../common/context/request-context.interface';
import { LeadFlowClientSettingsEntity } from '../leadflow-settings/entities/leadflow-client-settings.entity';
import { toBrandContext } from '../social-planner/services/social-brand-context.port';
import {
  resolveBusinessModeDates,
  resolveHolidays,
} from '../social-planner/services/commemorative-dates.resolver';

export type LeadFlowAgendaSpecialDateKind =
  | 'holiday'
  | 'optional_holiday'
  | 'business_mode';

export interface LeadFlowAgendaSpecialDate {
  /** ISO calendar day, `YYYY-MM-DD`. */
  date: string;
  key: string;
  label: string;
  kind: LeadFlowAgendaSpecialDateKind;
  country: string;
}

/** A year view asks for 12 months; anything wider is a mistake, not a use. */
const MAX_RANGE_DAYS = 400;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Holidays and business-mode dates the Agenda paints over the calendar.
 *
 * Read-only and derived: nothing is stored. The country and Business Mode come
 * from the company's own LeadFlow settings, resolved through the same
 * company-aware scope as every other LeadFlow read, so a client-mode request
 * can never see another company's configuration. The dates are editorial
 * calendar days, never instants, so there is no timezone in this path.
 */
@Injectable()
export class LeadFlowAgendaSpecialDatesService {
  constructor(
    @InjectRepository(LeadFlowClientSettingsEntity, 'agency')
    private readonly settingsRepository: Repository<LeadFlowClientSettingsEntity>,
  ) {}

  async list(
    context: RequestContext,
    from: string | undefined,
    to: string | undefined,
  ): Promise<LeadFlowAgendaSpecialDate[]> {
    const period = this.parsePeriod(from, to);
    const { country, businessMode } = await this.loadCompanyFacts(context);

    const holidays = resolveHolidays({ ...period, country }).map(
      (entry): LeadFlowAgendaSpecialDate => ({
        date: entry.date,
        key: entry.key,
        label: entry.observed ? `${entry.label} (observado)` : entry.label,
        kind: entry.holiday === 'optional' ? 'optional_holiday' : 'holiday',
        country: entry.country,
      }),
    );
    const modeDates = resolveBusinessModeDates({
      ...period,
      country,
      businessMode,
    }).map(
      (entry): LeadFlowAgendaSpecialDate => ({
        date: entry.date,
        key: entry.key,
        label: entry.label,
        kind: 'business_mode',
        country: entry.country,
      }),
    );

    return [...holidays, ...modeDates].sort(
      (left, right) =>
        left.date.localeCompare(right.date) ||
        kindRank(left.kind) - kindRank(right.kind) ||
        left.label.localeCompare(right.label),
    );
  }

  private parsePeriod(from: string | undefined, to: string | undefined) {
    if (!from || !to || !ISO_DAY.test(from) || !ISO_DAY.test(to)) {
      throw new BadRequestException(
        'from and to are required as YYYY-MM-DD dates.',
      );
    }
    const start = Date.parse(`${from}T00:00:00Z`);
    const end = Date.parse(`${to}T00:00:00Z`);
    if (
      Number.isNaN(start) ||
      Number.isNaN(end) ||
      new Date(start).toISOString().slice(0, 10) !== from ||
      new Date(end).toISOString().slice(0, 10) !== to
    ) {
      throw new BadRequestException('from and to must be real calendar dates.');
    }
    if (end < start) {
      throw new BadRequestException('to must not be before from.');
    }
    if ((end - start) / 86_400_000 > MAX_RANGE_DAYS) {
      throw new BadRequestException(
        `The period cannot exceed ${MAX_RANGE_DAYS} days.`,
      );
    }
    return { periodStart: from, periodEnd: to };
  }

  private async loadCompanyFacts(context: RequestContext) {
    const scope = resolveCompanyAwareScope(context);
    const settings = await this.settingsRepository.findOne({
      where: {
        tenantId: scope.tenantId,
        workspaceId: scope.workspaceId,
        // A raw null is not a safe TypeORM filter: it matches every row.
        agencyClientId:
          scope.agencyClientId === null ? IsNull() : scope.agencyClientId,
        companyContextId:
          scope.companyContextId === null ? IsNull() : scope.companyContextId,
      },
    });
    if (!settings) return { country: null, businessMode: null };

    const published = asRecord(settings.companyContextPublished);
    const brand = toBrandContext(
      Object.keys(published).length > 0
        ? published
        : asRecord(settings.companyContextDraft),
      settings.businessModeKey,
    );
    return { country: brand.country, businessMode: brand.businessMode };
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function kindRank(kind: LeadFlowAgendaSpecialDateKind): number {
  return kind === 'holiday' ? 0 : kind === 'optional_holiday' ? 1 : 2;
}
