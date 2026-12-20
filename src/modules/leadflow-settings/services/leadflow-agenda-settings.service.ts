import { Injectable, NotFoundException } from '@nestjs/common';
import type { RequestContext } from '../../../common/context/request-context.interface';
import {
  isAvailabilityConfigured,
  normalizeAgendaAvailability,
} from '../../appointments/agent-appointment-availability';
import type { LeadFlowJsonObject } from '../types/leadflow-settings.types';
import { LeadFlowClientSettingsService } from './leadflow-client-settings.service';

const BUSINESS_HOURS_PATH = 'service.businessHours';

const record = (value: unknown): LeadFlowJsonObject =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as LeadFlowJsonObject)
    : {};

/**
 * 2026-12-03 — the company's agenda settings (calendar preferences and the
 * business hours the agent also reads), narrowed for the Client Area: only
 * `metadata.appointmentsCalendar` and the business hours are read or written,
 * never the rest of the LeadFlow configuration. The hours go live right away
 * only when the draft holds no other pending change; otherwise they stay in
 * the draft for the agency's next publication.
 */
@Injectable()
export class LeadFlowAgendaSettingsService {
  constructor(private readonly settings: LeadFlowClientSettingsService) {}

  private clientId(ctx: RequestContext) {
    const clientId =
      ctx.managedContext?.operatingMode === 'client'
        ? ctx.managedContext.clientId
        : null;
    if (!clientId) throw new NotFoundException('LeadFlow settings not found.');
    return clientId;
  }

  async get(ctx: RequestContext) {
    const current = await this.settings.getSettings(ctx, this.clientId(ctx));
    return this.view(current);
  }

  async update(
    ctx: RequestContext,
    input: {
      appointmentsCalendar?: LeadFlowJsonObject;
      businessHours?: string;
      /** AG7: when and with whom the agent may book. Stored cleaned. */
      availability?: LeadFlowJsonObject;
    },
  ) {
    const clientId = this.clientId(ctx);
    const current = await this.settings.getSettings(ctx, clientId);
    const before = await this.settings.previewCompanyContext(ctx, clientId);
    const othersPending = before.changes.some(
      (change) => change.fieldPath !== BUSINESS_HOURS_PATH,
    );
    const draft = record(current.companyContextDraft);
    const hours = input.businessHours;
    let next = await this.settings.updateSettings(ctx, clientId, {
      ...(hours !== undefined
        ? {
            clientPromptConfig: {
              ...record(current.clientPromptConfig),
              businessHours: hours,
            },
            companyContextDraft: {
              ...draft,
              service: { ...record(draft.service), businessHours: hours },
            },
          }
        : {}),
      metadata: {
        ...record(current.metadata),
        ...(input.appointmentsCalendar !== undefined
          ? { appointmentsCalendar: input.appointmentsCalendar }
          : {}),
        ...(input.availability !== undefined
          ? {
              agendaAvailability: normalizeAgendaAvailability(
                input.availability,
              ) as unknown as LeadFlowJsonObject,
            }
          : {}),
      },
    });
    let published = false;
    if (hours !== undefined && !othersPending) {
      const preview = await this.settings.previewCompanyContext(ctx, clientId);
      if (preview.hasChanges) {
        const result = await this.settings.publishCompanyContext(
          ctx,
          clientId,
          preview.hash,
        );
        if (result) next = result;
        published = true;
      }
    }
    return { ...this.view(next), published, pendingPublication: othersPending };
  }

  private view(settings: {
    metadata: LeadFlowJsonObject;
    clientPromptConfig: LeadFlowJsonObject;
    companyContextDraft: LeadFlowJsonObject;
    companyContextPublished: LeadFlowJsonObject;
  }) {
    const hoursOf = (context: LeadFlowJsonObject) => {
      const value = record(context.service).businessHours;
      return typeof value === 'string' ? value : undefined;
    };
    const promptHours = settings.clientPromptConfig?.businessHours;
    const availability = normalizeAgendaAvailability(
      settings.metadata?.agendaAvailability,
    );
    return {
      metadata: {
        appointmentsCalendar: record(settings.metadata?.appointmentsCalendar),
      },
      // `configured` is what lets the agent book: without it a seller agent
      // only asks the team (AG6), and the screen says so to the owner.
      availability,
      availabilityConfigured: isAvailabilityConfigured(availability),
      clientPromptConfig:
        typeof promptHours === 'string' ? { businessHours: promptHours } : {},
      companyContextDraft: {
        service: {
          businessHours: hoursOf(record(settings.companyContextDraft)),
        },
      },
      companyContextPublished: {
        service: {
          businessHours: hoursOf(record(settings.companyContextPublished)),
        },
      },
    };
  }
}
