import { BusinessModeActionPlanner } from '../../inbox/runtime/agent-decision-v1.service';
import { businessModeFieldSpecs } from '../../crm/catalog/crm-opportunity-field.catalog';
import { LeadFlowBusinessMode } from '../enums/leadflow-business-mode.enum';
import { readConversationPlaybook } from '../types/conversation-playbook.types';
import {
  BUSINESS_MODE_FIELD_CATALOG,
  playbookKeyOf,
  readBusinessContextValue,
} from './business-mode-fields.catalog';
import { LEADFLOW_BUSINESS_MODE_TEMPLATES } from './business-mode-templates.catalog';

const COMMON_KEYS = [
  'lead_name',
  'company',
  'need',
  'urgency',
  'objection',
  'intent',
  'cta_accepted',
];

const templateOf = (key: LeadFlowBusinessMode) =>
  LEADFLOW_BUSINESS_MODE_TEMPLATES.find((item) => item.key === key)!;

describe('Business Mode field catalog', () => {
  const modes = Object.values(LeadFlowBusinessMode);

  it('declares every mode, with unique, addressable keys', () => {
    expect(Object.keys(BUSINESS_MODE_FIELD_CATALOG).sort()).toEqual(
      [...modes].sort(),
    );
    for (const mode of modes) {
      const { fields } = BUSINESS_MODE_FIELD_CATALOG[mode];
      const keys = fields.map((spec) => spec.key);
      expect(new Set(keys).size).toBe(keys.length);
      const modelKeys = fields
        .filter((spec) => spec.agentExtractable)
        .map(playbookKeyOf);
      expect(new Set(modelKeys).size).toBe(modelKeys.length);
      for (const spec of fields) {
        expect(spec.key).toMatch(/^[A-Za-z0-9_-]{1,80}$/);
        // A legacy key can never shadow the canonical one it resolves to.
        expect(spec.aliases ?? []).not.toContain(spec.key);
        if (spec.type === 'select')
          expect(spec.options?.length).toBeGreaterThan(0);
      }
      expect(fields.some((spec) => spec.defaultVisible)).toBe(true);
    }
  });

  it('never lets the model write a dated field: it records what the lead said', () => {
    for (const mode of modes) {
      for (const spec of BUSINESS_MODE_FIELD_CATALOG[mode].fields) {
        if (spec.type === 'date' || spec.type === 'datetime') {
          expect(spec.agentExtractable).toBe(false);
        }
      }
    }
  });

  it('feeds the template, the playbook and the card from the same keys', () => {
    for (const mode of modes) {
      const template = templateOf(mode);
      const playbook = readConversationPlaybook(template.metadata)!;
      const catalogKeys = new Set(
        BUSINESS_MODE_FIELD_CATALOG[mode].fields.map((spec) => spec.key),
      );

      expect(template.qualificationFields.map((field) => field.key)).toEqual(
        BUSINESS_MODE_FIELD_CATALOG[mode].fields.map((spec) => spec.key),
      );
      expect(
        (
          template.metadata.fieldCatalog as { fields: Array<{ key: string }> }
        ).fields.map((field) => field.key),
      ).toEqual([...catalogKeys]);

      const commonTargets = new Set(
        BUSINESS_MODE_FIELD_CATALOG[mode].inheritsCommon,
      );
      for (const rule of playbook.qualificationFields) {
        const target = rule.crmTarget!.replace('business_context.', '');
        // Either one of the mode's own fields, or a common fact it opted into.
        expect(catalogKeys.has(target) || commonTargets.has(rule.key)).toBe(
          true,
        );
      }
      for (const key of BUSINESS_MODE_FIELD_CATALOG[mode].inheritsCommon) {
        expect(COMMON_KEYS).toContain(key);
      }
    }
  });

  it('asks a pizzeria about orders, not about budget and deadline', () => {
    const playbook = readConversationPlaybook(
      templateOf(LeadFlowBusinessMode.RestaurantsFood).metadata,
    )!;
    const keys = playbook.qualificationFields.map((rule) => rule.key);
    expect(keys).toEqual(
      expect.arrayContaining(['requestType', 'orderItems', 'deliveryAddress']),
    );
    for (const absent of ['budget', 'deadline', 'service_interest']) {
      expect(keys).not.toContain(absent);
    }
    // Party size matters for a reservation, not as a blanket requirement.
    const required = BUSINESS_MODE_FIELD_CATALOG.restaurants_food.fields
      .filter((spec) => spec.requiredFor?.includes('qualification'))
      .map((spec) => spec.key);
    expect(required).toEqual(['requestType', 'fulfillmentType']);
    expect(playbook.ctaPolicy.requiredContextFields).toEqual(['requestType']);
  });

  it('keeps the agency playbook keys the model already knows', () => {
    const playbook = readConversationPlaybook(
      templateOf(LeadFlowBusinessMode.AgencyServices).metadata,
    )!;
    const byKey = Object.fromEntries(
      playbook.qualificationFields.map((rule) => [rule.key, rule.crmTarget]),
    );
    expect(byKey).toMatchObject({
      niche: 'business_context.leadNiche',
      service_interest: 'business_context.projectType',
      paid_ads_experience: 'business_context.paidAdsExperience',
      budget: 'business_context.estimatedBudget',
      deadline: 'business_context.desiredDeadline',
    });
  });

  it('tells the model which values an extractable select accepts', () => {
    const qualify = readConversationPlaybook(
      templateOf(LeadFlowBusinessMode.RestaurantsFood).metadata,
    )!.phases.find((phase) => phase.key === 'qualify')!;
    expect(qualify.guidance.join('\n')).toContain(
      'em requestType use somente um destes valores: order, reservation, event, question',
    );
  });

  it('reads a fact stored under an old key, preferring the canonical one', () => {
    expect(
      readBusinessContextValue({ tipo_de_solicitacao: 'order' }, 'requestType'),
    ).toBe('order');
    expect(
      readBusinessContextValue(
        { requestType: 'reservation', tipo_de_solicitacao: 'order' },
        'requestType',
      ),
    ).toBe('reservation');
    expect(
      readBusinessContextValue({ budget: 'R$ 5 mil' }, 'estimatedBudget'),
    ).toBe('R$ 5 mil');
    expect(readBusinessContextValue(null, 'requestType')).toBeUndefined();
  });

  it('exposes the same keys to the CRM field picker and marks the essential ones', () => {
    const template = templateOf(LeadFlowBusinessMode.RestaurantsFood);
    const specs = businessModeFieldSpecs(template.qualificationFields);
    const request = specs.find(
      (spec) => spec.key === 'businessContext.requestType',
    );
    expect(request).toMatchObject({
      type: 'enum',
      essential: true,
      aliases: ['tipo_de_solicitacao'],
    });
    expect(request?.options?.map((option) => option.value)).toEqual([
      'order',
      'reservation',
      'event',
      'question',
    ]);
    expect(
      specs.find((spec) => spec.key === 'businessContext.partySize')?.essential,
    ).toBe(false);
  });
});

describe('Restaurants end to end: what the agent captures is what the card reads', () => {
  it('lands the model fact under the key the CRM definition declares', async () => {
    const template = templateOf(LeadFlowBusinessMode.RestaurantsFood);
    const playbook = readConversationPlaybook(template.metadata)!;
    const planner = new BusinessModeActionPlanner({
      getRepository: () => ({ createQueryBuilder: jest.fn() }),
    } as never);

    const facts = [
      ['requestType', 'order'],
      ['fulfillmentType', 'delivery'],
      ['orderItems', '2 pizzas de calabresa'],
      ['deliveryAddress', 'Rua das Flores, 10'],
      ['requestedSchedule', 'hoje às 20h'],
    ];
    const plan = await planner.plan({
      tenantId: 'tenant',
      workspaceId: 'workspace',
      businessMode: template.key,
      opportunity: null,
      opportunityWillBeEnsured: true,
      playbook,
      decision: {
        schema_version: 1,
        reply: 'Anotado!',
        follow_text: null,
        follow_text_next_day: null,
        stage_key: null,
        stage_name: null,
        tags: [],
        handoff: false,
        handoff_reason: null,
        agent_summary: 'Pedido de pizza',
        service: null,
        urgency: 'normal',
        close_reason: null,
        confidence: 0.9,
        evidence_refs: ['message:1'],
        extracted_facts: facts.map(([field_key, value]) => ({
          field_key,
          proposed_target: 'business_context.unsafe',
          value,
          evidence_refs: ['message:1'],
          confidence: 0.9,
          requires_confirmation: false,
          update_intent: 'enrich' as const,
        })),
        recommended_cta: null,
        proposed_phase: null,
        stage_transition: null,
        proposed_actions: [],
      } as never,
    });

    // Apply the way the governed worker does: target minus its prefix.
    const businessContext: Record<string, unknown> = {};
    for (const action of plan.filter((item) => item.type === 'set_fact')) {
      expect(action.allowed).toBe(true);
      businessContext[action.crmTarget!.replace('business_context.', '')] =
        action.value;
    }

    // Every field the CRM card/drawer declares for the mode resolves the value.
    const declared = new Map(
      (
        template.metadata.fieldCatalog as { fields: Array<{ key: string }> }
      ).fields.map((field) => [field.key, field]),
    );
    for (const [key, value] of facts) {
      expect(declared.has(key)).toBe(true);
      expect(readBusinessContextValue(businessContext, key)).toBe(value);
    }
  });
});
