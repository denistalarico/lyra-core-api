import { LeadFlowBusinessMode } from '../enums/leadflow-business-mode.enum';
import type { LeadFlowJsonObject } from '../types/leadflow-settings.types';
import type { ConversationQualificationFieldRule } from '../types/conversation-playbook.types';

/**
 * The one list of facts each Business Mode knows about a lead.
 *
 * Before this file three vocabularies described the same fact: the template
 * generated a pt-BR slug from a label (`tipo_de_solicitacao`), the playbook
 * mapped English keys by substring (`need`, `budget`), and the CRM screen kept
 * its own camelCase list (`requestType`). The agent wrote one, the card read
 * another, and the captured value never showed up. Now everything derives from
 * this catalog:
 *
 * - the template's `qualificationFields` (Lead Score, stage policies, picker);
 * - the playbook's `qualificationFields` (what the model may extract and where
 *   it lands: `businessContext.<key>`);
 * - `metadata.fieldCatalog`, which the CRM screens render from.
 *
 * `key` is the canonical key stored in `crm_opportunities.business_context`.
 * Óticas keep their snake_case pt-BR keys: they were already aligned by hand,
 * and the prescription rules in the prompt cite them by name.
 *
 * Old keys keep resolving through `aliases` at read time. Nothing is migrated
 * and nothing writes an alias: a new fact always lands under the canonical key.
 */

export type BusinessModeFieldType =
  | 'text'
  | 'number'
  | 'date'
  | 'datetime'
  | 'select'
  | 'boolean';

/** What a field is needed for. Absent or empty = optional everywhere. */
export type BusinessModeFieldPurpose =
  | 'qualification'
  | 'order'
  | 'reservation';

export type BusinessModeFieldSpec = {
  /** Canonical key under `businessContext`. */
  key: string;
  label: string;
  /** Short name on the CRM card. */
  cardLabel: string;
  type: BusinessModeFieldType;
  options?: { value: string; label: string }[];
  placeholder?: string;
  /**
   * The model may extract it from the conversation. Never true for `date` and
   * `datetime`: the model writes what the lead said ("sábado às 20h"), which a
   * date input cannot hold. A person confirms it into the dated field.
   */
  agentExtractable: boolean;
  /**
   * `qualification` marks what a qualified lead must have told us: it feeds the
   * Lead Score and, in declaration order, the playbook's essential fields (the
   * first one is the minimum before the agent may pitch). `order` and
   * `reservation` mark what each flow needs; they replace the old blanket
   * `required: true`, which made a pizzeria ask for "party size" on a delivery.
   */
  requiredFor?: BusinessModeFieldPurpose[];
  /** Shown on the CRM card by default. */
  defaultVisible: boolean;
  /** Keys this fact used to be stored under. Read, never written. */
  aliases?: string[];
  /**
   * The key the model uses in `extracted_facts` when it must differ from `key`
   * (the agency playbook's `niche`, `budget`…). The value still lands under
   * `key`, so the CRM and the agent agree on the destination.
   */
  playbookKey?: string;
};

export type BusinessModeFieldSet = {
  fields: BusinessModeFieldSpec[];
  /**
   * Which cross-mode facts (`commonConversationFields`) this mode asks about.
   * A pizzeria is no longer offered "budget" and "deadline" to extract.
   */
  inheritsCommon: string[];
};

const YES_NO = [
  { value: 'true', label: 'Sim' },
  { value: 'false', label: 'Não' },
];

function field(
  key: string,
  label: string,
  cardLabel: string,
  extra: Partial<BusinessModeFieldSpec> & { type?: BusinessModeFieldType } = {},
): BusinessModeFieldSpec {
  const type = extra.type ?? 'text';
  const isDated = type === 'date' || type === 'datetime';
  return {
    key,
    label,
    cardLabel,
    type,
    agentExtractable: !isDated,
    defaultVisible: false,
    ...(type === 'boolean' ? { options: YES_NO } : {}),
    ...extra,
  };
}

function select(
  key: string,
  label: string,
  cardLabel: string,
  options: [string, string][],
  extra: Partial<BusinessModeFieldSpec> = {},
): BusinessModeFieldSpec {
  return field(key, label, cardLabel, {
    ...extra,
    type: 'select',
    options: options.map(([value, text]) => ({ value, label: text })),
  });
}

const QUALIFICATION: BusinessModeFieldPurpose[] = ['qualification'];

const BASE_COMMON = ['lead_name', 'need', 'urgency', 'intent', 'cta_accepted'];
const WITH_OBJECTION = [...BASE_COMMON, 'objection'];

export const BUSINESS_MODE_FIELD_CATALOG: Record<
  LeadFlowBusinessMode,
  BusinessModeFieldSet
> = {
  [LeadFlowBusinessMode.AgencyServices]: {
    inheritsCommon: [
      'lead_name',
      'company',
      'need',
      'urgency',
      'objection',
      'intent',
      'cta_accepted',
    ],
    fields: [
      field('leadNiche', 'Nicho do lead', 'Nicho', {
        placeholder: 'Ex.: varejo, saúde, SaaS',
        defaultVisible: true,
        playbookKey: 'niche',
        aliases: ['niche'],
      }),
      field('projectType', 'Serviço ou projeto de interesse', 'Interesse', {
        placeholder: 'Ex.: tráfego pago, branding, consultoria',
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        playbookKey: 'service_interest',
        aliases: ['tipo_de_projeto', 'serviceInterest', 'service_interest'],
      }),
      field('paidAdsExperience', 'Já investe em anúncios', 'Anúncios', {
        type: 'boolean',
        defaultVisible: true,
        playbookKey: 'paid_ads_experience',
        aliases: ['paid_ads_experience'],
      }),
      field('estimatedBudget', 'Orçamento estimado', 'Orçamento', {
        placeholder: 'Ex.: R$ 5 mil a R$ 10 mil',
        requiredFor: QUALIFICATION,
        playbookKey: 'budget',
        aliases: ['orcamento_estimado', 'budget'],
      }),
      field('desiredDeadline', 'Prazo desejado', 'Prazo', {
        requiredFor: QUALIFICATION,
        playbookKey: 'deadline',
        aliases: ['prazo_desejado', 'deadline'],
      }),
      field('companyWebsite', 'Site ou Instagram da empresa', 'Site'),
      field('isDecisionMaker', 'É quem decide a contratação', 'Decisor', {
        type: 'boolean',
      }),
      field('hasInternalTeam', 'Já tem equipe interna', 'Equipe interna', {
        type: 'boolean',
      }),
    ],
  },
  [LeadFlowBusinessMode.LocalServices]: {
    inheritsCommon: BASE_COMMON,
    fields: [
      field('requestedService', 'Serviço desejado', 'Serviço', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['servico_desejado'],
      }),
      field('location', 'Bairro ou cidade', 'Local', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['bairro_ou_cidade'],
      }),
      field('scheduleWindow', 'Janela de horário', 'Horário', {
        aliases: ['janela_de_horario'],
      }),
      field('address', 'Endereço ou CEP', 'Endereço'),
      field('assetType', 'Tipo de imóvel ou equipamento', 'Tipo'),
    ],
  },
  [LeadFlowBusinessMode.ClinicsEsthetics]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('procedureInterest', 'Procedimento de interesse', 'Procedimento', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['procedimento_de_interesse'],
      }),
      field('patientGoal', 'Objetivo do paciente', 'Objetivo', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['objetivo_do_paciente'],
      }),
      field('availability', 'Disponibilidade', 'Disponibilidade'),
      field('isFirstVisit', 'Primeira consulta', 'Primeira vez', {
        type: 'boolean',
      }),
      select('coverageType', 'Convênio ou particular', 'Pagamento', [
        ['insurance', 'Convênio'],
        ['private', 'Particular'],
      ]),
      select('ageGroup', 'Faixa etária', 'Faixa etária', [
        ['child', 'Criança'],
        ['adult', 'Adulto'],
      ]),
      field('referralSource', 'Como conheceu', 'Origem'),
    ],
  },
  [LeadFlowBusinessMode.RestaurantsFood]: {
    inheritsCommon: BASE_COMMON,
    fields: [
      select(
        'requestType',
        'Tipo de solicitação',
        'Solicitação',
        [
          ['order', 'Pedido'],
          ['reservation', 'Reserva'],
          ['event', 'Evento'],
          ['question', 'Dúvida'],
        ],
        {
          defaultVisible: true,
          requiredFor: QUALIFICATION,
          aliases: ['tipo_de_solicitacao'],
        },
      ),
      select(
        'fulfillmentType',
        'Entrega, retirada ou local',
        'Atendimento',
        [
          ['delivery', 'Entrega'],
          ['pickup', 'Retirada'],
          ['dine_in', 'Consumo no local'],
        ],
        { defaultVisible: true, requiredFor: QUALIFICATION },
      ),
      field('orderItems', 'Itens do pedido', 'Itens', {
        requiredFor: ['order'],
      }),
      field('itemNotes', 'Observações dos itens', 'Obs. dos itens'),
      field('deliveryAddress', 'Endereço ou bairro de entrega', 'Endereço', {
        requiredFor: ['order'],
      }),
      field('paymentMethod', 'Forma de pagamento', 'Pagamento', {
        requiredFor: ['order'],
      }),
      field('changeFor', 'Troco para', 'Troco'),
      field(
        'requestedSchedule',
        'Data e horário desejados',
        'Horário desejado',
        {
          requiredFor: ['reservation'],
          aliases: ['data_e_horario'],
        },
      ),
      field('partySize', 'Quantidade de pessoas', 'Pessoas', {
        type: 'number',
        placeholder: 'Ex.: 4',
        requiredFor: ['reservation'],
        aliases: ['quantidade_de_pessoas'],
      }),
      field(
        'reservationNotes',
        'Ocasião ou observações da reserva',
        'Obs. da reserva',
      ),
      field('scheduledAt', 'Data e horário confirmados', 'Horário', {
        type: 'datetime',
      }),
      field('orderTotal', 'Valor total', 'Total', {
        type: 'number',
        agentExtractable: false,
      }),
    ],
  },
  [LeadFlowBusinessMode.RealEstate]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('propertyType', 'Tipo de imóvel', 'Imóvel', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['tipo_de_imovel'],
      }),
      field('investmentRange', 'Faixa de investimento', 'Investimento', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['faixa_de_investimento'],
      }),
      field('desiredRegion', 'Região desejada', 'Região', {
        aliases: ['regiao_desejada'],
      }),
      select('purpose', 'Finalidade', 'Finalidade', [
        ['buy', 'Comprar'],
        ['rent', 'Alugar'],
      ]),
      field('bedrooms', 'Quartos e vagas', 'Quartos'),
      field('needsFinancing', 'Precisa de financiamento', 'Financiamento', {
        type: 'boolean',
      }),
      field('moveDeadline', 'Prazo de mudança', 'Mudança'),
    ],
  },
  [LeadFlowBusinessMode.EducationCourses]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('courseInterest', 'Curso de interesse', 'Curso', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['curso_de_interesse'],
      }),
      field('currentLevel', 'Nível atual', 'Nível', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['nivel_atual'],
      }),
      field('learningGoal', 'Objetivo de aprendizagem', 'Objetivo', {
        aliases: ['objetivo_de_aprendizagem'],
      }),
      select('modality', 'Modalidade', 'Modalidade', [
        ['in_person', 'Presencial'],
        ['online', 'Online'],
        ['hybrid', 'Híbrido'],
      ]),
      select('shift', 'Turno', 'Turno', [
        ['morning', 'Manhã'],
        ['afternoon', 'Tarde'],
        ['evening', 'Noite'],
      ]),
      field('studentAgeOrGuardian', 'Idade ou responsável (se menor)', 'Aluno'),
      field('wantsTrialClass', 'Quer aula experimental', 'Experimental', {
        type: 'boolean',
      }),
    ],
  },
  [LeadFlowBusinessMode.Automotive]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('vehicleOrService', 'Modelo ou serviço', 'Veículo/serviço', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['modelo_ou_servico'],
      }),
      field('desiredYearRange', 'Ano ou faixa desejada', 'Ano/faixa', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['ano_ou_faixa_desejada'],
      }),
      field('paymentMethod', 'Forma de pagamento', 'Pagamento', {
        aliases: ['forma_de_pagamento'],
      }),
      select('intentType', 'Compra, venda, troca ou serviço', 'Intenção', [
        ['buy', 'Compra'],
        ['sell', 'Venda'],
        ['trade', 'Troca'],
        ['service', 'Serviço'],
      ]),
      field('tradeInVehicle', 'Carro na troca', 'Troca'),
      field('downPayment', 'Entrada', 'Entrada'),
      field('needsFinancing', 'Precisa de financiamento', 'Financiamento', {
        type: 'boolean',
      }),
    ],
  },
  [LeadFlowBusinessMode.RetailStore]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('desiredProduct', 'Produto desejado', 'Produto', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['produto_desejado'],
      }),
      field('storeLocation', 'Unidade ou cidade', 'Unidade', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['unidade_ou_cidade'],
      }),
      field('pickupPreference', 'Preferência de retirada', 'Retirada', {
        aliases: ['preferencia_de_retirada'],
      }),
      field('productVariation', 'Variação (tamanho, cor)', 'Variação'),
      field('quantity', 'Quantidade', 'Quantidade', { type: 'number' }),
      field('desiredBy', 'Prazo desejado', 'Prazo'),
    ],
  },
  [LeadFlowBusinessMode.EcommerceLight]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('desiredProduct', 'Produto de interesse', 'Produto', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['produto_de_interesse'],
      }),
      field('mainQuestion', 'Dúvida principal', 'Dúvida', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['duvida_principal'],
      }),
      field('deliveryPreference', 'Preferência de entrega', 'Entrega', {
        aliases: ['preferencia_de_entrega'],
      }),
      field('postalCode', 'CEP', 'CEP'),
      field('orderNumber', 'Número do pedido', 'Pedido'),
      field('exchangeReason', 'Motivo da troca', 'Troca'),
    ],
  },
  [LeadFlowBusinessMode.EventsTourism]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('experienceType', 'Tipo de experiência', 'Experiência', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['tipo_de_experiencia'],
      }),
      field('desiredDate', 'Data desejada', 'Data', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['data_desejada'],
      }),
      field('partySize', 'Número de pessoas', 'Pessoas', {
        type: 'number',
        aliases: ['numero_de_pessoas'],
      }),
      field('flexibleDates', 'Datas flexíveis', 'Datas flexíveis', {
        type: 'boolean',
      }),
      field('groupComposition', 'Adultos e crianças', 'Grupo'),
      field('estimatedBudget', 'Orçamento', 'Orçamento', {
        playbookKey: 'budget',
        aliases: ['budget'],
      }),
      field('destination', 'Destino ou cidade', 'Destino'),
      // Hospedagem ("Pedidos e reservas"): a reserva é uma solicitação que a
      // equipe confirma. Texto livre, como `desiredDate`; o tipo de acomodação
      // vem dos itens cadastrados.
      field('checkInDate', 'Data de check-in', 'Check-in'),
      field('checkOutDate', 'Data de check-out', 'Check-out'),
      field('accommodationType', 'Tipo de acomodação', 'Acomodação'),
      field('reservationNotes', 'Observações da reserva', 'Obs. da reserva'),
    ],
  },
  [LeadFlowBusinessMode.LegalAccounting]: {
    inheritsCommon: ['lead_name', 'company', 'need', 'intent', 'cta_accepted'],
    fields: [
      field('serviceArea', 'Área do atendimento', 'Área', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['area_do_atendimento'],
      }),
      // Same slot `set_urgency` writes for every mode; declared here so the
      // card shows it and the model's `urgency` fact lands where it is read.
      field('urgency', 'Prazo ou urgência', 'Urgência', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        playbookKey: 'urgency',
        aliases: ['prazo_ou_urgencia'],
      }),
      field('caseSummary', 'Resumo do caso (sem dados sensíveis)', 'Caso', {
        aliases: ['resumo_do_caso'],
      }),
      select('personType', 'Pessoa física ou jurídica', 'PF/PJ', [
        ['individual', 'Pessoa física'],
        ['company', 'Pessoa jurídica'],
      ]),
      field('hasOngoingCase', 'Processo em andamento', 'Em andamento', {
        type: 'boolean',
      }),
      field('availableDocuments', 'Documentos disponíveis', 'Documentos'),
    ],
  },
  [LeadFlowBusinessMode.FitnessWellness]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('mainGoal', 'Objetivo principal', 'Objetivo', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['objetivo_principal'],
      }),
      field('currentLevel', 'Nível atual', 'Nível', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
        aliases: ['nivel_atual'],
      }),
      field('availability', 'Disponibilidade de horários', 'Horários', {
        aliases: ['disponibilidade_de_horarios'],
      }),
      field('modality', 'Modalidade', 'Modalidade'),
      field(
        'hasRestriction',
        'Tem restrição de saúde (sem detalhar)',
        'Restrição',
        {
          type: 'boolean',
        },
      ),
      field('previousExperience', 'Experiência prévia', 'Experiência'),
    ],
  },
  [LeadFlowBusinessMode.OpticalStore]: {
    inheritsCommon: WITH_OBJECTION,
    fields: [
      field('necessidade', 'Necessidade', 'Necessidade', {
        defaultVisible: true,
        requiredFor: QUALIFICATION,
      }),
      select(
        'situacao_da_receita',
        'Situação da receita',
        'Receita',
        [
          ['sem receita', 'Sem receita'],
          ['enviada', 'Enviada, a conferir'],
          ['ilegivel', 'Ilegível'],
          ['vencida', 'Vencida'],
        ],
        { defaultVisible: true, requiredFor: QUALIFICATION },
      ),
      field('tipo_de_lente', 'Tipo de lente', 'Lente'),
      field('preferencia_de_armacao', 'Preferência de armação', 'Armação'),
      select('para_quem', 'Para quem', 'Para quem', [
        ['adult', 'Adulto'],
        ['child', 'Criança'],
      ]),
      field(
        'usa_lentes_de_contato',
        'Usa lentes de contato',
        'Lentes de contato',
        {
          type: 'boolean',
        },
      ),
      field('convenio', 'Convênio', 'Convênio'),
      field('faixa_de_preco', 'Faixa de preço', 'Preço'),
    ],
  },
};

export function businessModeFieldSet(key: string): BusinessModeFieldSet | null {
  return (
    (BUSINESS_MODE_FIELD_CATALOG as Record<string, BusinessModeFieldSet>)[
      key
    ] ?? null
  );
}

/** The key the model uses for this field in `extracted_facts`. */
export function playbookKeyOf(spec: BusinessModeFieldSpec): string {
  return spec.playbookKey ?? spec.key;
}

/** What the template persists as `qualificationFields` (Lead Score, policies). */
export function templateQualificationFields(
  key: LeadFlowBusinessMode,
): LeadFlowJsonObject[] {
  return BUSINESS_MODE_FIELD_CATALOG[key].fields.map((spec) => ({
    key: spec.key,
    label: spec.label,
    type: spec.type,
    required: spec.requiredFor?.includes('qualification') === true,
    agentExtractable: spec.agentExtractable,
    ...(spec.options ? { options: spec.options } : {}),
    ...(spec.aliases?.length ? { aliases: spec.aliases } : {}),
  }));
}

/** What the CRM screens render, published under `metadata.fieldCatalog`. */
export function templateFieldCatalog(
  key: LeadFlowBusinessMode,
): LeadFlowJsonObject {
  return {
    version: 1,
    fields: BUSINESS_MODE_FIELD_CATALOG[key].fields.map((spec) => ({
      key: spec.key,
      label: spec.label,
      cardLabel: spec.cardLabel,
      type: spec.type,
      defaultVisible: spec.defaultVisible,
      agentExtractable: spec.agentExtractable,
      ...(spec.placeholder ? { placeholder: spec.placeholder } : {}),
      ...(spec.options ? { options: spec.options } : {}),
      ...(spec.aliases?.length ? { aliases: spec.aliases } : {}),
      ...(spec.requiredFor?.length ? { requiredFor: spec.requiredFor } : {}),
    })),
  } as unknown as LeadFlowJsonObject;
}

function valueTypeOf(
  spec: BusinessModeFieldSpec,
): ConversationQualificationFieldRule['valueType'] {
  if (spec.type === 'boolean') return 'boolean';
  if (spec.type === 'number') return 'number';
  return 'string';
}

/** The extractable fields of a mode as playbook rules. */
export function catalogPlaybookRules(
  key: LeadFlowBusinessMode,
): ConversationQualificationFieldRule[] {
  return BUSINESS_MODE_FIELD_CATALOG[key].fields
    .filter((spec) => spec.agentExtractable)
    .map((spec) => ({
      key: playbookKeyOf(spec),
      source: 'conversation' as const,
      requiredFor: spec.requiredFor ?? [],
      crmTarget: `business_context.${spec.key}`,
      valueType: valueTypeOf(spec),
      overwritePolicy: 'human_verified_wins' as const,
    }));
}

/**
 * One guidance line per extractable select, so the model writes a value the
 * card can label (`order`, not "Pedido"). Booleans are typed by the schema.
 */
export function selectValueGuidance(
  key: LeadFlowBusinessMode,
  alreadyCovered = '',
): string[] {
  return BUSINESS_MODE_FIELD_CATALOG[key].fields
    .filter(
      (spec) =>
        spec.agentExtractable &&
        spec.type === 'select' &&
        spec.options &&
        !alreadyCovered.includes(playbookKeyOf(spec)),
    )
    .map(
      (spec) =>
        `em ${playbookKeyOf(spec)} use somente um destes valores: ${spec.options!.map((option) => option.value).join(', ')}`,
    );
}

const ALIASES_BY_KEY: Map<string, string[]> = (() => {
  const map = new Map<string, Set<string>>();
  for (const set of Object.values(BUSINESS_MODE_FIELD_CATALOG)) {
    for (const spec of set.fields) {
      if (!spec.aliases?.length) continue;
      const bucket = map.get(spec.key) ?? new Set<string>();
      for (const alias of spec.aliases) bucket.add(alias);
      map.set(spec.key, bucket);
    }
  }
  return new Map([...map].map(([key, aliases]) => [key, [...aliases]]));
})();

function isFilled(value: unknown) {
  return value !== undefined && value !== null && value !== '';
}

/**
 * Reads one fact from an opportunity's `businessContext`, falling back to the
 * keys it used to be stored under. The only place that knows about aliases, so
 * the CRM card, the Lead Score and stage policies all see the same value.
 */
export function readBusinessContextValue(
  context: Record<string, unknown> | null | undefined,
  key: string,
): unknown {
  if (!context) return undefined;
  const direct = context[key];
  if (isFilled(direct)) return direct;
  for (const alias of ALIASES_BY_KEY.get(key) ?? []) {
    if (isFilled(context[alias])) return context[alias];
  }
  return direct;
}
