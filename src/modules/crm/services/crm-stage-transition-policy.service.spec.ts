import { BadRequestException, ConflictException } from '@nestjs/common';
import { ContactAddressEntity } from '../../contacts/entities/contact-address.entity';
import { ContactEntity } from '../../contacts/entities/contact.entity';
import { InboxMessageEntity } from '../../inbox/entities/inbox-message.entity';
import { CrmOpportunityEntity } from '../entities/crm-opportunity.entity';
import { CrmStageEntity } from '../entities/crm-stage.entity';
import { CrmStageTransitionPolicyEntity } from '../entities/crm-stage-transition-policy.entity';
import { CrmLeadScoreStateEntity } from '../lead-score/entities/crm-lead-score-state.entity';
import { CrmStageTransitionPolicyService } from './crm-stage-transition-policy.service';

const ctx = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  workspaceId: '00000000-0000-4000-8000-000000000002',
  userId: '00000000-0000-4000-8000-000000000003',
};

function opportunity(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000010',
    tenantId: ctx.tenantId,
    workspaceId: ctx.workspaceId,
    pipelineId: '00000000-0000-4000-8000-000000000020',
    stageId: '00000000-0000-4000-8000-000000000030',
    status: 'open',
    title: 'Lead governado',
    contactName: 'Ada',
    contactPhone: null,
    businessContext: { score: 'qualified' },
    rowVersion: 7,
    ...overrides,
  } as unknown as CrmOpportunityEntity;
}

function stage(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000031',
    tenantId: ctx.tenantId,
    workspaceId: ctx.workspaceId,
    pipelineId: '00000000-0000-4000-8000-000000000020',
    type: 'open',
    isWonStage: false,
    isLostStage: false,
    operationMode: 'hybrid',
    ...overrides,
  } as CrmStageEntity;
}

function policy(overrides: Record<string, unknown> = {}) {
  return {
    id: '00000000-0000-4000-8000-000000000090',
    tenantId: ctx.tenantId,
    workspaceId: ctx.workspaceId,
    pipelineId: '00000000-0000-4000-8000-000000000020',
    fromStageId: '00000000-0000-4000-8000-000000000030',
    toStageId: '00000000-0000-4000-8000-000000000031',
    allowedActors: ['human'],
    requiredFields: ['contactName'],
    conditionContract: {
      all: [
        {
          field: 'businessContext.score',
          operator: 'equals',
          value: 'qualified',
        },
      ],
    },
    reasonCodes: ['manual_stage_move'],
    status: 'published',
    version: 2,
    ...overrides,
  } as CrmStageTransitionPolicyEntity;
}

function harness(
  resolvedPolicy: CrmStageTransitionPolicyEntity | null,
  leadScoreState: { score: number; band: string } | null = null,
  inboundMessageCount = 0,
) {
  const findOne = jest.fn().mockResolvedValue(resolvedPolicy);
  const leadScoreFindOne = jest.fn().mockResolvedValue(leadScoreState);
  const manager = {
    getRepository: jest.fn((entity) => {
      if (entity === CrmStageTransitionPolicyEntity) return { findOne };
      if (entity === CrmLeadScoreStateEntity) {
        return { findOne: leadScoreFindOne };
      }
      if (entity === InboxMessageEntity) {
        return { count: jest.fn().mockResolvedValue(inboundMessageCount) };
      }
      throw new Error('Unexpected repository');
    }),
  };
  return {
    service: new CrmStageTransitionPolicyService({} as never),
    manager,
    findOne,
    leadScoreFindOne,
  };
}

describe('CrmStageTransitionPolicyService', () => {
  it('allows the verified refusal on a governed lost stage and still blocks generic automatic loss', async () => {
    const published = policy({ reasonCodes: ['automatic_stage_advance'] });
    const { service, manager } = harness(published);
    const current = opportunity({ autonomyMode: 'automatic' });
    const destination = stage({ type: 'lost', isLostStage: true });
    const check = (verifiedRefusal: boolean, target = destination) =>
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        current,
        target,
        { type: 'system' },
        'automatic_stage_advance',
        verifiedRefusal,
      );

    await expect(check(true)).resolves.toBe(published);
    await expect(check(false)).rejects.toMatchObject({
      response: { reasonCode: 'automatic_terminal_transition' },
    });
    await expect(
      check(true, stage({ type: 'won', isWonStage: true })),
    ).rejects.toMatchObject({
      response: { reasonCode: 'automatic_terminal_transition' },
    });
    await expect(
      check(true, stage({ type: 'lost', operationMode: 'human_managed' })),
    ).rejects.toMatchObject({
      response: { reasonCode: 'human_managed_destination' },
    });
    published.reasonCodes = ['manual_stage_move'];
    await expect(check(true)).rejects.toMatchObject({
      response: { reasonCode: 'reason_code_not_allowed' },
    });
  });

  it('rejects terminal sources and entry destinations while defining a policy', () => {
    const service = new CrmStageTransitionPolicyService({} as never);
    const assertEdge = (
      service as unknown as {
        assertConfigurableEdge(
          fromStage: CrmStageEntity,
          toStage: CrmStageEntity,
        ): void;
      }
    ).assertConfigurableEdge.bind(service);

    expect(() =>
      assertEdge(
        stage({ isWonStage: true, type: 'won' }),
        stage({ id: '00000000-0000-4000-8000-000000000032' }),
      ),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          code: 'CRM_STAGE_TRANSITION_TERMINAL_SOURCE',
        }),
      }),
    );

    expect(() =>
      assertEdge(
        stage(),
        stage({
          id: '00000000-0000-4000-8000-000000000032',
          isInitialStage: true,
          role: 'entry',
        }),
      ),
    ).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({
          code: 'CRM_STAGE_TRANSITION_INITIAL_DESTINATION',
        }),
      }),
    );
  });

  it('catalogues only published, non-terminal AI destinations in the current scope', async () => {
    const current = stage({
      id: '00000000-0000-4000-8000-000000000030',
      name: 'Novo',
    });
    const eligible = stage({ name: 'Qualificado' });
    const humanOnly = stage({
      id: '00000000-0000-4000-8000-000000000032',
      name: 'Negociação humana',
      operationMode: 'human_managed',
    });
    const terminal = stage({
      id: '00000000-0000-4000-8000-000000000033',
      name: 'Ganho',
      type: 'won',
      isWonStage: true,
    });
    const published = policy({
      allowedActors: ['ai'],
      reasonCodes: ['ai_qualified'],
      aiGuidance: 'Somente quando qualificado.',
    });
    const policies = [
      published,
      policy({
        id: 'policy-human',
        toStageId: humanOnly.id,
        allowedActors: ['ai'],
      }),
      policy({
        id: 'policy-terminal',
        toStageId: terminal.id,
        allowedActors: ['ai'],
      }),
      policy({
        id: 'policy-user-only',
        allowedActors: ['human'],
      }),
    ];
    const stageRepository = {
      findOne: jest.fn().mockResolvedValue(current),
      find: jest.fn().mockResolvedValue([eligible, humanOnly, terminal]),
    };
    const policyRepository = { find: jest.fn().mockResolvedValue(policies) };
    const service = new CrmStageTransitionPolicyService({
      getRepository: jest.fn((entity) =>
        entity === CrmStageEntity ? stageRepository : policyRepository,
      ),
    } as never);

    await expect(
      service.getAiTransitionCatalog(ctx, opportunity()),
    ).resolves.toMatchObject({
      opportunityId: '00000000-0000-4000-8000-000000000010',
      opportunityRowVersion: 7,
      currentStageId: current.id,
      capabilities: {
        canProposeStageTransition: true,
        canApplyTerminalTransition: false,
      },
      destinations: [
        {
          toStageId: eligible.id,
          transitionPolicyId: published.id,
          transitionPolicyVersion: 2,
          currentlyEligible: true,
          missingFields: [],
          conditionsMet: true,
        },
      ],
    });
    expect(policyRepository.find).toHaveBeenCalledWith(
      expect.objectContaining({
        // Jest asymmetric matchers are intentionally dynamic at this boundary.
        // eslint-disable-next-line @typescript-eslint/no-unsafe-assignment
        where: expect.objectContaining({ status: 'published' }),
      }),
    );
  });

  it('marks a destination ineligible while canonical requirements are missing', async () => {
    const current = stage({
      id: '00000000-0000-4000-8000-000000000030',
      name: 'Novo',
    });
    const target = stage({ name: 'Qualificado' });
    const stageRepository = {
      findOne: jest.fn().mockResolvedValue(current),
      find: jest.fn().mockResolvedValue([target]),
    };
    const policyRepository = {
      find: jest.fn().mockResolvedValue([
        policy({
          allowedActors: ['ai'],
          requiredFields: ['contactName', 'contactPhone'],
          reasonCodes: ['ai_qualified'],
        }),
      ]),
    };
    const service = new CrmStageTransitionPolicyService({
      getRepository: jest.fn((entity) =>
        entity === CrmStageEntity ? stageRepository : policyRepository,
      ),
    } as never);

    await expect(
      service.getAiTransitionCatalog(ctx, opportunity()),
    ).resolves.toMatchObject({
      capabilities: { canProposeStageTransition: false },
      destinations: [
        {
          toStageId: target.id,
          currentlyEligible: false,
          presentFields: ['contactName'],
          missingFields: ['contactPhone'],
        },
      ],
    });
  });

  it('rejects a catalog request outside the opportunity workspace', async () => {
    const service = new CrmStageTransitionPolicyService({} as never);

    await expect(
      service.getAiTransitionCatalog(
        { ...ctx, workspaceId: '00000000-0000-4000-8000-000000000099' },
        opportunity(),
      ),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('accepts a human transition only when the published contract matches', async () => {
    const expected = policy();
    const { service, manager } = harness(expected);

    await expect(
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity(),
        stage(),
        { type: 'user', userId: ctx.userId },
        'manual_stage_move',
      ),
    ).resolves.toBe(expected);
  });

  it('fails closed when no published edge exists', async () => {
    const { service, manager } = harness(null);

    await expect(
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity(),
        stage(),
        { type: 'user' },
        'manual_stage_move',
      ),
    ).rejects.toMatchObject({
      response: {
        code: 'CRM_STAGE_TRANSITION_BLOCKED',
        reasonCode: 'transition_policy_missing',
      },
    });
  });

  it('blocks automatic terminal transitions before policy lookup', async () => {
    const { service, manager, findOne } = harness(policy());

    await expect(
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity(),
        stage({ type: 'won', isWonStage: true }),
        { type: 'automation' },
        'automation_qualified',
      ),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(findOne).not.toHaveBeenCalled();
  });

  it('returns the missing canonical fields without mutating the opportunity', async () => {
    const { service, manager } = harness(
      policy({ requiredFields: ['contactName', 'contactPhone'] }),
    );

    await expect(
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity(),
        stage(),
        { type: 'user' },
        'manual_stage_move',
      ),
    ).rejects.toMatchObject({
      response: {
        reasonCode: 'required_fields_missing',
        missingFields: ['contactPhone'],
      },
    });
  });

  it('treats a sent D+0 follow-up as a present transition field', async () => {
    const expected = policy({ requiredFields: ['followUp.d0'] });
    const { service, manager } = harness(expected);

    await expect(
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity({
          metadata: {
            followUp: {
              attempts: [
                {
                  stepKey: 'd0',
                  result: 'sent',
                  channel: 'whatsapp',
                  at: '2026-10-29T12:00:00.000Z',
                  runId: 'run-1',
                },
              ],
            },
          },
        }),
        stage(),
        { type: 'user', userId: ctx.userId },
        'manual_stage_move',
      ),
    ).resolves.toBe(expected);
  });

  it('blocks an automatic move to qualification before the lead replies', async () => {
    const expected = policy({
      allowedActors: ['automation'],
      reasonCodes: ['automatic_stage_advance'],
    });
    const { service, manager } = harness(expected, null, 0);

    await expect(
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity({
          contactName: 'Ada Lovelace',
          contactPhone: '+5511999999999',
          inboxConversationId: 'conversation-1',
        }),
        stage({ role: 'qualification' }),
        { type: 'automation' },
        'automatic_stage_advance',
      ),
    ).rejects.toMatchObject({
      response: {
        code: 'CRM_STAGE_TRANSITION_BLOCKED',
        reasonCode: 'lead_reply_required',
      },
    });
  });

  it('blocks an automatic qualification for a placeholder contact', async () => {
    const expected = policy({
      allowedActors: ['automation'],
      reasonCodes: ['automatic_stage_advance'],
    });
    const { service, manager } = harness(expected, null, 1);

    await expect(
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity({
          contactName: 'Contato do WhatsApp',
          contactPhone: '+5511999999999',
          inboxConversationId: 'conversation-1',
        }),
        stage({ role: 'qualification' }),
        { type: 'automation' },
        'automatic_stage_advance',
      ),
    ).rejects.toMatchObject({
      response: { reasonCode: 'contact_basic_data_required' },
    });
  });

  it('allows automatic qualification after valid identity and a reply', async () => {
    const expected = policy({
      allowedActors: ['automation'],
      reasonCodes: ['automatic_stage_advance'],
    });
    const { service, manager } = harness(expected, null, 1);

    await expect(
      service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity({
          contactName: 'Ada Lovelace',
          contactEmail: 'ada@example.com',
          inboxConversationId: 'conversation-1',
        }),
        stage({ role: 'qualification' }),
        { type: 'automation' },
        'automatic_stage_advance',
      ),
    ).resolves.toBe(expected);
  });

  describe('lead score qualification (Fase 1C)', () => {
    const bandCondition = {
      all: [
        { field: 'leadScore.band', operator: 'in', value: ['warm', 'hot'] },
      ],
    };
    const scoreCondition = {
      all: [{ field: 'leadScore.score', operator: 'gte', value: 30 }],
    };

    it('blocks a human transition when the score band is below the minimum', async () => {
      const { service, manager } = harness(
        policy({ requiredFields: [], conditionContract: bandCondition }),
        { score: 8, band: 'cold' },
      );

      await expect(
        service.assertTransitionAllowedWithinTransaction(
          manager as never,
          ctx,
          opportunity(),
          stage(),
          { type: 'user' },
          'manual_stage_move',
        ),
      ).rejects.toMatchObject({
        response: {
          code: 'CRM_STAGE_TRANSITION_BLOCKED',
          reasonCode: 'conditions_not_met',
          failedFields: ['leadScore.band'],
        },
      });
    });

    it('allows a human transition when the score band meets the minimum', async () => {
      const expected = policy({
        requiredFields: [],
        conditionContract: bandCondition,
      });
      const { service, manager } = harness(expected, {
        score: 30,
        band: 'warm',
      });

      await expect(
        service.assertTransitionAllowedWithinTransaction(
          manager as never,
          ctx,
          opportunity(),
          stage(),
          { type: 'user' },
          'manual_stage_move',
        ),
      ).resolves.toBe(expected);
    });

    it('blocks when the numeric score is below the gte threshold', async () => {
      const { service, manager } = harness(
        policy({ requiredFields: [], conditionContract: scoreCondition }),
        { score: 10, band: 'cold' },
      );

      await expect(
        service.assertTransitionAllowedWithinTransaction(
          manager as never,
          ctx,
          opportunity(),
          stage(),
          { type: 'user' },
          'manual_stage_move',
        ),
      ).rejects.toMatchObject({
        response: {
          reasonCode: 'conditions_not_met',
          failedFields: ['leadScore.score'],
        },
      });
    });

    it('fails closed on a score gate when the lead was never scored', async () => {
      const { service, manager, leadScoreFindOne } = harness(
        policy({ requiredFields: [], conditionContract: scoreCondition }),
        null,
      );

      await expect(
        service.assertTransitionAllowedWithinTransaction(
          manager as never,
          ctx,
          opportunity(),
          stage(),
          { type: 'user' },
          'manual_stage_move',
        ),
      ).rejects.toMatchObject({
        response: { reasonCode: 'conditions_not_met' },
      });
      expect(leadScoreFindOne).toHaveBeenCalledTimes(1);
    });

    it('never queries the score when no policy field references it', async () => {
      const { service, manager, leadScoreFindOne } = harness(policy());

      await service.assertTransitionAllowedWithinTransaction(
        manager as never,
        ctx,
        opportunity(),
        stage(),
        { type: 'user' },
        'manual_stage_move',
      );

      expect(leadScoreFindOne).not.toHaveBeenCalled();
    });

    it('reflects the loaded band in the AI transition catalog, reading it once', async () => {
      const current = stage({
        id: '00000000-0000-4000-8000-000000000030',
        name: 'Novo',
      });
      const target = stage({ name: 'Qualificado' });
      const stageRepository = {
        findOne: jest.fn().mockResolvedValue(current),
        find: jest.fn().mockResolvedValue([target]),
      };
      const policyRepository = {
        find: jest.fn().mockResolvedValue([
          policy({
            allowedActors: ['ai'],
            requiredFields: [],
            reasonCodes: ['ai_qualified'],
            conditionContract: bandCondition,
          }),
        ]),
      };
      const leadScoreRepository = {
        findOne: jest.fn().mockResolvedValue({ score: 30, band: 'warm' }),
      };
      const service = new CrmStageTransitionPolicyService({
        getRepository: jest.fn((entity) => {
          if (entity === CrmStageEntity) return stageRepository;
          if (entity === CrmLeadScoreStateEntity) return leadScoreRepository;
          return policyRepository;
        }),
      } as never);

      await expect(
        service.getAiTransitionCatalog(ctx, opportunity()),
      ).resolves.toMatchObject({
        destinations: [
          {
            toStageId: target.id,
            conditionsMet: true,
            currentlyEligible: true,
            criteria: ['leadScore.band:in:["warm","hot"]'],
          },
        ],
      });
      expect(leadScoreRepository.findOne).toHaveBeenCalledTimes(1);
    });
  });

  describe('contact and product conditions', () => {
    function contactHarness(
      resolvedPolicy: CrmStageTransitionPolicyEntity,
      contact: Record<string, unknown> | null,
      addresses: Array<Record<string, unknown>> = [],
    ) {
      const contactFindOne = jest.fn().mockResolvedValue(contact);
      const addressFind = jest.fn().mockResolvedValue(addresses);
      const manager = {
        getRepository: jest.fn((entity) => {
          if (entity === CrmStageTransitionPolicyEntity) {
            return { findOne: jest.fn().mockResolvedValue(resolvedPolicy) };
          }
          if (entity === ContactEntity) return { findOne: contactFindOne };
          if (entity === ContactAddressEntity) return { find: addressFind };
          throw new Error('Unexpected repository');
        }),
      };
      return {
        service: new CrmStageTransitionPolicyService({} as never),
        manager,
        contactFindOne,
      };
    }

    const run = (
      h: ReturnType<typeof contactHarness>,
      opp = opportunity({ contactId: 'contact-1' }),
    ) =>
      h.service.assertTransitionAllowedWithinTransaction(
        h.manager as never,
        ctx,
        opp,
        stage(),
        { type: 'user' },
        'manual_stage_move',
      );

    it('requires contact facts read from the linked contact and its main address', async () => {
      const expected = policy({
        requiredFields: ['contact.documentNumber', 'contact.address.city'],
        conditionContract: {},
      });
      const h = contactHarness(
        expected,
        { type: 'person', documentNumber: '123.456.789-09' },
        [
          { type: 'other', city: 'Outra' },
          { type: 'main', city: 'Curitiba' },
        ],
      );

      await expect(run(h)).resolves.toBe(expected);
    });

    it('blocks when a required contact fact is missing', async () => {
      const h = contactHarness(
        policy({
          requiredFields: ['contact.documentNumber', 'contact.address.city'],
          conditionContract: {},
        }),
        { type: 'organization', documentNumber: null },
        [],
      );

      await expect(run(h)).rejects.toMatchObject({
        response: {
          reasonCode: 'required_fields_missing',
          missingFields: ['contact.documentNumber', 'contact.address.city'],
        },
      });
    });

    it('treats an opportunity without a contact as having no contact facts', async () => {
      const h = contactHarness(
        policy({ requiredFields: ['contact.type'], conditionContract: {} }),
        null,
      );

      await expect(
        run(h, opportunity({ contactId: null })),
      ).rejects.toMatchObject({
        response: { reasonCode: 'required_fields_missing' },
      });
      expect(h.contactFindOne).not.toHaveBeenCalled();
    });

    it('never queries the contact when no policy field references it', async () => {
      const h = contactHarness(policy(), { type: 'person' });

      await run(h);

      expect(h.contactFindOne).not.toHaveBeenCalled();
    });

    it('routes by the registered product the agent identified', async () => {
      const productRule = {
        all: [
          {
            field: 'businessContext.service',
            operator: 'in' as const,
            value: ['Gestão de tráfego', 'Site institucional'],
          },
        ],
      };
      const matching = policy({
        requiredFields: [],
        conditionContract: productRule,
      });

      await expect(
        run(
          contactHarness(matching, null),
          opportunity({ businessContext: { service: 'Site institucional' } }),
        ),
      ).resolves.toBe(matching);
      await expect(
        run(
          contactHarness(matching, null),
          opportunity({ businessContext: { service: 'Consultoria' } }),
        ),
      ).rejects.toMatchObject({
        response: {
          reasonCode: 'conditions_not_met',
          failedFields: ['businessContext.service'],
        },
      });
    });
  });

  describe('getAutomationDestinations', () => {
    const from = () =>
      stage({ id: '00000000-0000-4000-8000-000000000030', name: 'Novo' });
    const to = () => stage({ name: 'Qualificado' });

    function service(
      policies: CrmStageTransitionPolicyEntity[],
      stages: CrmStageEntity[],
    ) {
      const policyRepository = { find: jest.fn().mockResolvedValue(policies) };
      const stageRepository = { find: jest.fn().mockResolvedValue(stages) };
      return new CrmStageTransitionPolicyService({
        getRepository: jest.fn((entity) =>
          entity === CrmStageEntity ? stageRepository : policyRepository,
        ),
      } as never);
    }

    it('offers only edges a published automation policy admits, to non-terminal stages', async () => {
      const target = to();
      const won = stage({
        id: '00000000-0000-4000-8000-000000000033',
        name: 'Ganho',
        type: 'won',
        isWonStage: true,
      });
      const svc = service(
        [
          policy({
            allowedActors: ['automation'],
            toStageId: target.id,
            reasonCodes: ['auto_qualified'],
          }),
          policy({
            id: 'policy-won',
            allowedActors: ['automation'],
            toStageId: won.id,
          }),
          policy({ id: 'policy-human-only', allowedActors: ['human'] }),
        ],
        [from(), target, won],
      );

      const destinations = await svc.getAutomationDestinations(
        ctx,
        '00000000-0000-4000-8000-000000000020',
      );

      expect(destinations).toEqual([
        expect.objectContaining({
          toStageId: target.id,
          toStageName: 'Qualificado',
          fromStageName: 'Novo',
          reasonCodes: ['auto_qualified'],
        }),
      ]);
    });

    it('returns nothing when no policy admits automations', async () => {
      const svc = service(
        [policy({ allowedActors: ['human'] })],
        [from(), to()],
      );

      await expect(
        svc.getAutomationDestinations(
          ctx,
          '00000000-0000-4000-8000-000000000020',
        ),
      ).resolves.toEqual([]);
    });
  });

  describe('CRM-managed automatic movement rules', () => {
    function service(input: {
      opportunity?: CrmOpportunityEntity | null;
      policies: CrmStageTransitionPolicyEntity[];
      stages?: CrmStageEntity[];
      leadScore?: { score: number; band: string } | null;
    }) {
      const opportunityRepository = {
        findOne: jest.fn().mockResolvedValue(input.opportunity ?? null),
      };
      const policyRepository = {
        find: jest.fn().mockResolvedValue(input.policies),
      };
      const stageRepository = {
        find: jest.fn().mockResolvedValue(input.stages ?? []),
      };
      const leadScoreRepository = {
        findOne: jest.fn().mockResolvedValue(input.leadScore ?? null),
      };
      return new CrmStageTransitionPolicyService({
        getRepository: jest.fn((entity) => {
          if (entity === CrmOpportunityEntity) return opportunityRepository;
          if (entity === CrmStageEntity) return stageRepository;
          if (entity === CrmLeadScoreStateEntity) return leadScoreRepository;
          return policyRepository;
        }),
      } as never);
    }

    it('does not treat an unrestricted default policy as configuration', async () => {
      const svc = service({
        policies: [
          policy({
            allowedActors: ['human', 'automation'],
            requiredFields: [],
            conditionContract: {},
          }),
        ],
      });

      await expect(
        svc.hasConfiguredAutomationRules(
          ctx,
          '00000000-0000-4000-8000-000000000020',
        ),
      ).resolves.toBe(false);
    });

    it('resolves a field-qualified destination from the current stage', async () => {
      const target = stage({
        name: 'Qualificado',
        sortOrder: 20,
      });
      const svc = service({
        opportunity: opportunity({ autonomyMode: 'automatic' }),
        policies: [
          policy({
            allowedActors: ['human', 'automation'],
            requiredFields: ['contactName'],
            conditionContract: {},
            reasonCodes: ['automatic_stage_advance'],
          }),
        ],
        stages: [target],
      });

      await expect(
        svc.resolveEligibleAutomationDestination(
          ctx,
          '00000000-0000-4000-8000-000000000010',
        ),
      ).resolves.toEqual({
        toStageId: target.id,
        reasonCode: 'automatic_stage_advance',
      });
    });

    it('waits when the canonical Lead Score has not reached the threshold', async () => {
      const target = stage({ sortOrder: 20 });
      const svc = service({
        opportunity: opportunity({ autonomyMode: 'automatic' }),
        policies: [
          policy({
            allowedActors: ['automation'],
            requiredFields: [],
            conditionContract: {
              all: [{ field: 'leadScore.score', operator: 'gte', value: 70 }],
            },
            reasonCodes: ['automatic_stage_advance'],
          }),
        ],
        stages: [target],
        leadScore: { score: 60, band: 'warm' },
      });

      await expect(
        svc.resolveEligibleAutomationDestination(
          ctx,
          '00000000-0000-4000-8000-000000000010',
        ),
      ).resolves.toBeNull();
    });
  });

  describe('assertAutomationDestination', () => {
    function service(
      policies: CrmStageTransitionPolicyEntity[],
      toStage: CrmStageEntity | null,
    ) {
      const policyRepository = { find: jest.fn().mockResolvedValue(policies) };
      const stageRepository = {
        findOne: jest.fn().mockResolvedValue(toStage),
      };
      return new CrmStageTransitionPolicyService({
        getRepository: jest.fn((entity) =>
          entity === CrmStageEntity ? stageRepository : policyRepository,
        ),
      } as never);
    }

    it('accepts a destination and reason a published automation policy admits', async () => {
      const svc = service(
        [
          policy({
            allowedActors: ['automation'],
            reasonCodes: ['auto_qualified'],
          }),
        ],
        stage({ name: 'Qualificado' }),
      );

      await expect(
        svc.assertAutomationDestination(ctx, {
          toStageId: '00000000-0000-4000-8000-000000000031',
          reasonCode: 'auto_qualified',
        }),
      ).resolves.toBeUndefined();
    });

    it('refuses a reason no admitting policy declares', async () => {
      const svc = service(
        [
          policy({
            allowedActors: ['automation'],
            reasonCodes: ['auto_qualified'],
          }),
        ],
        stage(),
      );

      await expect(
        svc.assertAutomationDestination(ctx, {
          toStageId: '00000000-0000-4000-8000-000000000031',
          reasonCode: 'made_up',
        }),
      ).rejects.toMatchObject({
        response: { code: 'AUTOMATION_TRANSITION_NOT_ALLOWED' },
      });
    });

    it('refuses a destination only human policies admit', async () => {
      const svc = service(
        [
          policy({
            allowedActors: ['human'],
            reasonCodes: ['manual_stage_move'],
          }),
        ],
        stage(),
      );

      await expect(
        svc.assertAutomationDestination(ctx, {
          toStageId: '00000000-0000-4000-8000-000000000031',
          reasonCode: 'manual_stage_move',
        }),
      ).rejects.toMatchObject({
        response: { code: 'AUTOMATION_TRANSITION_NOT_ALLOWED' },
      });
    });

    it('refuses a terminal destination even when a policy admits it', async () => {
      const svc = service(
        [
          policy({
            allowedActors: ['automation'],
            reasonCodes: ['auto_qualified'],
          }),
        ],
        stage({ type: 'won', isWonStage: true }),
      );

      await expect(
        svc.assertAutomationDestination(ctx, {
          toStageId: '00000000-0000-4000-8000-000000000031',
          reasonCode: 'auto_qualified',
        }),
      ).rejects.toMatchObject({
        response: { code: 'AUTOMATION_TRANSITION_TERMINAL' },
      });
    });
  });
});

/**
 * The board is fail-closed, so a pipeline without policies is a pipeline where
 * nothing moves. These cover the seeding that makes it usable without asking a
 * non-technical operator to author 26 governed edges by hand.
 */
describe('CrmStageTransitionPolicyService.ensureDefaultPolicies', () => {
  const pipelineId = '00000000-0000-4000-8000-000000000020';

  function seedingHarness(
    existing: CrmStageTransitionPolicyEntity[],
    stages: CrmStageEntity[],
  ) {
    const created: Array<Record<string, unknown>> = [];
    const policyRepository = {
      find: jest.fn().mockResolvedValue(existing),
      create: jest.fn((input: Record<string, unknown>) => input),
      save: jest.fn(async (rows: Array<Record<string, unknown>>) => {
        created.push(...rows);
        return rows;
      }),
    };
    const stageRepository = { find: jest.fn().mockResolvedValue(stages) };
    const manager = {
      query: jest.fn().mockResolvedValue(undefined),
      getRepository: jest.fn((entity: unknown) =>
        entity === CrmStageTransitionPolicyEntity
          ? policyRepository
          : stageRepository,
      ),
    };
    const dataSource = {
      transaction: jest.fn((callback: (m: unknown) => unknown) =>
        callback(manager),
      ),
    };

    return {
      service: new CrmStageTransitionPolicyService(dataSource as never),
      created,
      policyRepository,
      manager,
    };
  }

  const entry = stage({
    id: '00000000-0000-4000-8000-000000000030',
    isInitialStage: true,
    sortOrder: 10,
  });
  const middle = stage({
    id: '00000000-0000-4000-8000-000000000031',
    sortOrder: 20,
  });
  const won = stage({
    id: '00000000-0000-4000-8000-000000000032',
    type: 'won',
    isWonStage: true,
    sortOrder: 30,
  });

  it('publishes the whole plan for a pipeline that has none', async () => {
    const { service, created } = seedingHarness([], [entry, middle, won]);

    const result = await service.ensureDefaultPolicies(
      ctx as never,
      pipelineId,
    );

    // entry→middle, entry→won, middle→won.
    expect(result).toEqual({ created: 3 });
    expect(created.every((policy) => policy.status === 'published')).toBe(true);
    expect(created.every((policy) => policy.version === 1)).toBe(true);
    expect(
      created.every((policy) => (policy.reasonCodes as string[]).length > 0),
    ).toBe(true);
  });

  it('never reopens an edge someone deleted or narrowed', async () => {
    const { service, created } = seedingHarness(
      [
        policy({
          fromStageId: entry.id,
          toStageId: middle.id,
          status: 'inactive',
          deletedAt: new Date(),
        }),
      ],
      [entry, middle, won],
    );

    const result = await service.ensureDefaultPolicies(
      ctx as never,
      pipelineId,
    );

    expect(result).toEqual({ created: 2 });
    expect(
      created.some(
        (item) => item.fromStageId === entry.id && item.toStageId === middle.id,
      ),
    ).toBe(false);
  });

  it('heals only pipelines that were never configured', async () => {
    const { service, policyRepository } = seedingHarness(
      [policy({ fromStageId: entry.id, toStageId: middle.id })],
      [entry, middle, won],
    );

    const result = await service.ensureDefaultPolicies(
      ctx as never,
      pipelineId,
      {
        onlyWhenUnconfigured: true,
      },
    );

    expect(result).toEqual({ created: 0 });
    expect(policyRepository.save).not.toHaveBeenCalled();
  });

  it('serializes concurrent seedings of the same pipeline', async () => {
    const { service, manager } = seedingHarness([], [entry, middle, won]);

    await service.ensureDefaultPolicies(ctx as never, pipelineId);

    // Per-edge locks would let two callers each read an empty plan and race
    // into the unique index on the published pair.
    expect(manager.query).toHaveBeenCalledWith(
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      [expect.stringContaining('crm-transition-pipeline:')],
    );
  });
});
