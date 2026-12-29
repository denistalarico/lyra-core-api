import { BadRequestException, Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import type { LeadFlowJsonObject } from '../types/leadflow-settings.types';

const ROOT_KEYS = new Set([
  'schemaVersion',
  'identity',
  'contact',
  'offers',
  'service',
  'qualification',
  'policies',
  'faq',
  'links',
  'legacyTone',
  // Niche-only fields a Business Mode declares itself (e.g. an optical
  // store's eye exam and prescription intake); see `segmentFields`.
  'segment',
]);

/**
 * Niche fields are saved flat in `clientPromptConfig` under their own context
 * path as key (`segment.eyeExam`), so no list of them is kept here.
 */
const SEGMENT_CONFIG_PREFIX = 'segment.';
const FORBIDDEN_KEY =
  /(secret|token|password|api.?key|credential|system.?prompt|developer.?instruction)/i;
const URL_KEY = /(url|website|link|links)$/i;

/**
 * Canonical root-key list, exposed so other modules (e.g. leadflow-briefing's
 * field-path validator) check against this single source of truth instead of
 * forking a copy that could drift from what normalize() actually accepts.
 */
export function getCompanyContextRootKeys(): string[] {
  return Array.from(ROOT_KEYS).filter((key) => key !== 'schemaVersion');
}

export function isForbiddenCompanyContextKey(key: string): boolean {
  return FORBIDDEN_KEY.test(key);
}

const SCALAR_FIELD_PATHS = [
  'identity.publicName',
  'identity.legalName',
  'identity.summary',
  'identity.valueProposition',
  'identity.differentiators',
  'identity.targetAudience',
  'identity.languages',
  'identity.timezone',
  'identity.regionsServed',
  'contact.website',
  'contact.phone',
  'contact.whatsapp',
  'contact.email',
  'contact.address.city',
  'contact.address.stateRegion',
  'contact.address.country',
  'service.businessHours',
  'service.handoffRules',
  'service.serviceLevel',
  'service.emergencyRules',
  'service.unsupportedRequests',
  'qualification.conversionGoal',
  'qualification.preferredCta',
  'qualification.essentialQuestions',
  'qualification.qualifiedCriteria',
  'qualification.disqualificationCriteria',
  'qualification.priorityServices',
  'qualification.urgencySignals',
  'policies',
];

/**
 * Fixed scalar leaf-field catalog, used only for "gap" detection (a field
 * with no value at all). Suggestion field-path validation (`isValidFieldPath`)
 * stays broader — it accepts anything under a valid root key, not just these.
 */
export function getCompanyContextScalarFieldPaths(): string[] {
  return [...SCALAR_FIELD_PATHS];
}

const FIELD_DESCRIPTIONS: Record<string, string> = {
  'identity.publicName': 'nome com que o negócio se apresenta ao público',
  'identity.legalName': 'razão social / nome jurídico',
  'identity.summary': 'resumo do que o negócio faz',
  'identity.valueProposition': 'proposta de valor principal',
  'identity.differentiators': 'diferenciais em relação a concorrentes',
  'identity.targetAudience': 'público-alvo atendido',
  'identity.languages': 'idiomas de atendimento',
  'identity.timezone': 'fuso horário de operação',
  'identity.regionsServed': 'regiões ou cidades atendidas',
  'contact.website': 'site oficial do negócio',
  'contact.phone': 'telefone principal de contato',
  'contact.whatsapp': 'número de WhatsApp do negócio',
  'contact.email': 'e-mail principal de contato',
  'contact.address.city': 'cidade do endereço físico',
  'contact.address.stateRegion': 'estado ou região do endereço físico',
  'contact.address.country': 'país do endereço físico',
  'service.businessHours': 'horários de atendimento',
  'service.handoffRules': 'quando transferir a conversa para um humano',
  'service.serviceLevel': 'prazo/SLA de resposta prometido',
  'service.emergencyRules': 'como tratar urgências e emergências',
  'service.unsupportedRequests': 'pedidos que o atendimento não resolve',
  'qualification.conversionGoal': 'objetivo de conversão da conversa',
  'qualification.preferredCta': 'chamada para ação preferida',
  'qualification.essentialQuestions': 'perguntas essenciais para qualificar',
  'qualification.qualifiedCriteria': 'o que caracteriza um lead qualificado',
  'qualification.disqualificationCriteria': 'o que desqualifica um contato',
  'qualification.priorityServices': 'serviços ou produtos prioritários',
  'qualification.urgencySignals': 'sinais de urgência do contato',
  policies:
    'políticas de pagamento, entrega, cancelamento, garantia e privacidade',
};

/**
 * The scalar catalog paired with a short pt-BR description of each field.
 * The briefing extraction prompt sends this so the model proposes only paths
 * that actually exist in the draft, instead of inventing plausible-looking
 * ones that `isValidFieldPath` would later reject.
 */
export function getCompanyContextFieldCatalog(): Array<{
  fieldPath: string;
  description: string;
}> {
  return SCALAR_FIELD_PATHS.map((fieldPath) => ({
    fieldPath,
    description: FIELD_DESCRIPTIONS[fieldPath] ?? fieldPath,
  }));
}

@Injectable()
export class CompanyContextService {
  normalize(value: LeadFlowJsonObject): LeadFlowJsonObject {
    for (const key of Object.keys(value)) {
      if (!ROOT_KEYS.has(key))
        throw new BadRequestException(`Unknown company context field: ${key}.`);
    }
    this.assertRootShape(value);
    const normalized = this.walk(value, '', 0) as LeadFlowJsonObject;
    normalized.schemaVersion = 1;
    const bytes = Buffer.byteLength(this.stableStringify(normalized), 'utf8');
    if (bytes > 64 * 1024)
      throw new BadRequestException('Company context exceeds 64 KiB.');
    return normalized;
  }

  private assertRootShape(value: LeadFlowJsonObject) {
    if (value.schemaVersion !== undefined && value.schemaVersion !== 1) {
      throw new BadRequestException(
        'Unsupported company context schema version.',
      );
    }
    for (const key of [
      'identity',
      'contact',
      'service',
      'qualification',
      'segment',
    ]) {
      const section = value[key];
      if (
        section !== undefined &&
        (!section || typeof section !== 'object' || Array.isArray(section))
      ) {
        throw new BadRequestException(
          `Company context section ${key} must be an object.`,
        );
      }
    }
    const contact = value.contact;
    if (this.isPlainObject(contact)) {
      if (
        contact.socialProfiles !== undefined &&
        !Array.isArray(contact.socialProfiles)
      ) {
        throw new BadRequestException(
          'Company context section contact.socialProfiles must be a list.',
        );
      }
      if (
        contact.address !== undefined &&
        !this.isPlainObject(contact.address)
      ) {
        throw new BadRequestException(
          'Company context section contact.address must be an object.',
        );
      }
    }
    for (const key of ['offers', 'faq', 'links']) {
      if (value[key] !== undefined && !Array.isArray(value[key])) {
        throw new BadRequestException(
          `Company context section ${key} must be a list.`,
        );
      }
    }
    if (
      value.legacyTone !== undefined &&
      typeof value.legacyTone !== 'string'
    ) {
      throw new BadRequestException('Company context legacyTone must be text.');
    }
  }

  /**
   * Seed a draft with the Business Mode's shipped copy, filling only what is
   * still empty. This is what turns a catalog default into something the end
   * user never has to see: the value is already in the context, so the screen
   * has nothing to ask. Anything already answered — by the operator or by the
   * briefing — always wins.
   */
  withDefaults(
    draft: LeadFlowJsonObject,
    defaults: LeadFlowJsonObject,
  ): LeadFlowJsonObject {
    const merged: LeadFlowJsonObject = { ...draft };

    for (const [section, sectionDefaults] of Object.entries(defaults)) {
      if (!this.isPlainObject(sectionDefaults)) continue;

      const currentValue = merged[section];
      const current = this.isPlainObject(currentValue)
        ? { ...currentValue }
        : {};

      for (const [field, fallback] of Object.entries(sectionDefaults)) {
        if (this.isBlank(current[field])) current[field] = fallback;
      }

      merged[section] = current;
    }

    return this.normalize(merged);
  }

  private isPlainObject(value: unknown): value is LeadFlowJsonObject {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  }

  private isBlank(value: unknown): boolean {
    if (value === undefined || value === null) return true;
    return typeof value === 'string' && value.trim() === '';
  }

  fromLegacy(value: LeadFlowJsonObject): LeadFlowJsonObject {
    // Only present when the mode asked something: a context without niche
    // fields keeps the exact shape (and hash) it always had.
    const segment = Object.fromEntries(
      Object.entries(value)
        .filter(
          ([key, answer]) =>
            key.startsWith(SEGMENT_CONFIG_PREFIX) && !this.isBlank(answer),
        )
        .map(([key, answer]) => [
          key.slice(SEGMENT_CONFIG_PREFIX.length),
          answer,
        ]),
    );
    // Same rule as `segment`: absent unless something was informed.
    const filled = (entries: Array<[string, unknown]>) =>
      Object.fromEntries(entries.filter(([, item]) => !this.isBlank(item)));
    const address = filled([
      ['city', value.contactCity],
      ['stateRegion', value.contactState],
      ['country', value.contactCountry],
    ]);
    const contact = {
      ...filled([
        ['website', value.contactWebsite],
        ['phone', value.contactPhone],
        ['whatsapp', value.contactWhatsapp],
        ['email', value.contactEmail],
      ]),
      ...(Object.keys(address).length ? { address } : {}),
      ...(Array.isArray(value.contactSocialProfiles)
        ? { socialProfiles: value.contactSocialProfiles }
        : {}),
    };
    return this.normalize({
      ...(Object.keys(segment).length ? { segment } : {}),
      ...(Object.keys(contact).length ? { contact } : {}),
      schemaVersion: 1,
      identity: {
        publicName: value.businessName ?? '',
        legalName: value.legalName ?? '',
        summary: value.businessSummary ?? '',
        valueProposition: value.valueProposition ?? '',
        differentiators: value.differentiators ?? '',
        targetAudience: value.targetAudience ?? '',
        languages: value.languages ?? '',
        timezone: value.timezone ?? '',
        regionsServed: value.regionsServed ?? '',
      },
      offers: this.fromLegacyList(value.mainOffers),
      service: {
        businessHours: value.businessHours ?? '',
        handoffRules: value.handoffRules ?? '',
        serviceLevel: value.serviceLevel ?? '',
        emergencyRules: value.emergencyRules ?? '',
        unsupportedRequests: value.unsupportedRequests ?? '',
      },
      qualification: {
        conversionGoal: value.conversionGoal ?? '',
        preferredCta: value.preferredCta ?? '',
        essentialQuestions: value.essentialQuestions ?? '',
        qualifiedCriteria: value.qualifiedCriteria ?? '',
        disqualificationCriteria: value.disqualificationCriteria ?? '',
        priorityServices: value.priorityServices ?? '',
        urgencySignals: value.urgencySignals ?? '',
      },
      policies: value.policies ?? '',
      faq: this.fromLegacyList(value.faq),
      links: this.fromLegacyList(value.links),
      legacyTone: value.tone ?? '',
    });
  }

  normalizePersisted(value: LeadFlowJsonObject): LeadFlowJsonObject {
    const compatible = { ...value };
    for (const key of ['offers', 'faq', 'links']) {
      if (typeof compatible[key] === 'string') {
        compatible[key] = this.splitLines(compatible[key]);
      }
    }
    return this.normalize(compatible);
  }

  hash(value: LeadFlowJsonObject) {
    return createHash('sha256')
      .update(this.stableStringify(value))
      .digest('hex');
  }

  preview(value: LeadFlowJsonObject) {
    const normalized = this.normalize(value);
    return this.buildPreview(normalized);
  }

  previewPersisted(value: LeadFlowJsonObject) {
    return this.buildPreview(this.normalizePersisted(value));
  }

  private buildPreview(normalized: LeadFlowJsonObject) {
    const serialized = this.stableStringify(normalized);
    return {
      schemaVersion: 1,
      hash: this.hash(normalized),
      bytes: Buffer.byteLength(serialized, 'utf8'),
      estimatedTokens: Math.ceil(serialized.length / 4),
      sections: Object.keys(normalized).filter(
        (key) => key !== 'schemaVersion',
      ),
      offerCount: Array.isArray(normalized.offers)
        ? normalized.offers.length
        : 0,
      faqCount: Array.isArray(normalized.faq) ? normalized.faq.length : 0,
      linkCount: Array.isArray(normalized.links) ? normalized.links.length : 0,
    };
  }

  private fromLegacyList(value: unknown): unknown[] {
    if (Array.isArray(value)) return value;
    if (typeof value === 'string') return this.splitLines(value);
    if (typeof value === 'number') return [String(value)];
    return [];
  }

  private splitLines(value: string): string[] {
    return value
      .split(/\r?\n/)
      .map((item) => item.trim())
      .filter(Boolean);
  }

  private walk(value: unknown, key: string, depth: number): unknown {
    if (depth > 8)
      throw new BadRequestException('Company context nesting is too deep.');
    if (FORBIDDEN_KEY.test(key))
      throw new BadRequestException(
        `Reserved or secret-like field is not allowed: ${key}.`,
      );
    if (typeof value === 'string') {
      if (value.length > 4_000)
        throw new BadRequestException(
          `Company context field ${key} exceeds 4000 characters.`,
        );
      const trimmed = value.trim();
      if (URL_KEY.test(key) && trimmed && !/^https?:\/\//i.test(trimmed)) {
        throw new BadRequestException(
          `Only http/https URLs are allowed in ${key}.`,
        );
      }
      return trimmed;
    }
    if (
      value === null ||
      typeof value === 'boolean' ||
      typeof value === 'number'
    )
      return value;
    if (Array.isArray(value)) {
      if (value.length > 100)
        throw new BadRequestException(
          `Company context list ${key} exceeds 100 items.`,
        );
      return value.map((item) => this.walk(item, key, depth + 1));
    }
    if (!value || typeof value !== 'object')
      throw new BadRequestException(`Invalid company context field: ${key}.`);
    const output: Record<string, unknown> = {};
    for (const [childKey, child] of Object.entries(
      value as Record<string, unknown>,
    )) {
      if (childKey.length > 80)
        throw new BadRequestException(
          'Company context field name is too long.',
        );
      output[childKey] = this.walk(child, childKey, depth + 1);
    }
    return output;
  }

  private stableStringify(value: unknown): string {
    if (Array.isArray(value))
      return `[${value.map((item) => this.stableStringify(item)).join(',')}]`;
    if (value && typeof value === 'object') {
      return `{${Object.keys(value)
        .sort()
        .map(
          (key) =>
            `${JSON.stringify(key)}:${this.stableStringify((value as Record<string, unknown>)[key])}`,
        )
        .join(',')}}`;
    }
    return JSON.stringify(value);
  }
}
