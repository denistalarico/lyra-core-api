import { ConflictException } from '@nestjs/common';
import { Readable } from 'stream';
import {
  canonicalConversationFacts,
  decisionRepairInstruction,
  InboxAgentRuntimeService,
  factualReplyIsSupported,
  isAppointmentHandoffMode,
  orderContextMessages,
  projectConversationEvidence,
} from './inbox-agent-runtime.service';
import { ConversationOwnershipService } from './conversation-ownership.service';
import {
  RoomAgentOperationalStatus,
  RoomOperationalSource,
} from '../../leadflow-agents/enums/room-operational.enums';

describe('InboxAgentRuntimeService safety contracts', () => {
  const serviceWith = (dataSource: unknown, operationsRoomState?: unknown) =>
    new InboxAgentRuntimeService(
      dataSource as never,
      {} as never,
      {} as never,
      {} as never,
      {} as never,
      {
        assert(value: unknown) {
          const item = value as Record<string, unknown>;
          if (!item || item.schema_version !== 1)
            throw new Error('decision_schema_invalid');
        },
      } as never,
      {} as never,
      operationsRoomState as never,
    );

  it('uses a non-generic channel profile name as canonical lead context', () => {
    expect(
      canonicalConversationFacts({ conversationTitle: 'Lead Sintético' }),
    ).toMatchObject({
      lead_name: { value: 'Lead Sintético', confidence: 1 },
    });
    expect(
      canonicalConversationFacts({ conversationTitle: 'Contato do WhatsApp' }),
    ).toEqual({});
    expect(
      canonicalConversationFacts({ conversationTitle: '+5511999999999' }),
    ).toEqual({});
  });

  it('tells a repair attempt the exact validation error and allowed evidence', () => {
    expect(
      decisionRepairInstruction('decision_evidence_invalid', [
        'message:2',
        'message:1',
        'message:2',
      ]),
    ).toContain(
      'REPAIR_ERROR: decision_evidence_invalid\nALLOWED_EVIDENCE_REFS: ["message:1","message:2"]',
    );
  });

  it('turns playbook context and CTA failures into actionable repair rules', () => {
    const missingContext = decisionRepairInstruction(
      'decision_playbook_cta_context_missing',
      ['message:current'],
      {
        allowedCtas: ['schedule_diagnostic'],
        requiredContextFields: ['lead_name', 'niche', 'paid_ads_experience'],
        missingContextFields: ['paid_ads_experience'],
        priorAgentReplies: 4,
        maxAgentRepliesWithoutCta: 3,
      },
    );
    expect(missingContext).toContain(
      'MISSING_CONTEXT_FIELDS: ["paid_ads_experience"]',
    );
    expect(missingContext).toContain(
      'registre-o em extracted_facts com evidence_refs válidas',
    );
    expect(missingContext).toContain(
      'inclua também recommended_cta na mesma decisão',
    );

    const requiredCta = decisionRepairInstruction(
      'decision_playbook_cta_required',
      ['message:current'],
      {
        allowedCtas: ['schedule_diagnostic', 'talk_to_specialist'],
        priorAgentReplies: 4,
        maxAgentRepliesWithoutCta: 3,
      },
    );
    expect(requiredCta).toContain('limite de respostas foi atingido (4/3)');
    expect(requiredCta).toContain(
      'ALLOWED_CTAS: ["schedule_diagnostic","talk_to_specialist"]',
    );
  });

  it('tells a scope violation which handoff the redirect needs', () => {
    const instruction = decisionRepairInstruction(
      'decision_scope_violation',
      ['message:current'],
      { scopeIntent: 'support_request', scopeHandoffReason: 'route:support' },
    );
    expect(instruction).toContain('intent="support_request"');
    expect(instruction).toContain('handoff=true');
    expect(instruction).toContain('"route:support"');
  });

  describe('persisting follow-up at decision time', () => {
    const makeCard = (overrides: Record<string, unknown> = {}) => ({
      id: 'opp-1',
      tenantId: 't',
      workspaceId: 'w',
      followMode: 'automatic',
      followMessage: 'Oi, tudo bem?' as string | null,
      metadata: {
        followUp: {
          texts: {
            d0: 'Oi, tudo bem?',
            d1: 'Passando de novo',
            source: 'agent',
          },
        },
      } as Record<string, unknown>,
      ...overrides,
    });
    const suspendedCard = () =>
      makeCard({
        followMode: 'disabled',
        followMessage: null,
        metadata: {
          followUp: {
            stopped: {
              reason: 'refusal_recognized',
              previousMode: 'automatic',
            },
          },
        },
      });
    const pendingMarker = () => ({
      leadflowOutreachStopped: {
        source: 'refusal_recognized',
        decisionId: null,
        awaitingAgent: true,
        sourceMessageId: 'message-1',
      },
    });

    const run = async (
      proposal: Record<string, unknown>,
      {
        metadata = {},
        card = makeCard(),
        // The refusal the prompt asked about.
        reviewed = 'message-1',
      }: {
        metadata?: Record<string, unknown>;
        card?: ReturnType<typeof makeCard>;
        reviewed?: string | null;
      } = {},
    ) => {
      const repository = {
        createQueryBuilder: jest.fn().mockReturnThis(),
        setFindOptions: jest.fn().mockReturnThis(),
        setLock: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([card]),
        update: jest.fn(),
      };
      const manager = { getRepository: () => repository };
      const conversation = {
        id: 'c-1',
        tenantId: 't',
        workspaceId: 'w',
        metadata,
      };
      const service = serviceWith({});
      const review = await (
        service as unknown as {
          persistDecisionFollowUp: (...args: unknown[]) => Promise<unknown>;
        }
      ).persistDecisionFollowUp(
        manager,
        conversation,
        card,
        {
          handoff: false,
          close_reason: null,
          follow_text: 'novo',
          follow_text_next_day: 'novo 2',
          evidence_refs: ['message:message-1'],
          ...proposal,
        },
        'decision-1',
        reviewed ?? undefined,
      );
      return { review, conversation, card, update: repository.update };
    };

    it.each([
      [{ handoff: true }, 'handoff'],
      [{ close_reason: 'lost' }, 'close_proposed'],
    ])('disables follow-up immediately for %j', async (proposal, source) => {
      const { conversation, update } = await run(proposal);
      expect(conversation.metadata).toMatchObject({
        leadflowOutreachStopped: { source, decisionId: 'decision-1' },
      });
      expect(update).toHaveBeenCalledWith(
        'opp-1',
        expect.objectContaining({
          followMode: 'disabled',
          followMessage: null,
          nextFollowUpAt: null,
          metadata: expect.objectContaining({
            followUp: expect.objectContaining({
              texts: expect.objectContaining({ d0: null, d1: null }),
              stopped: expect.objectContaining({ reason: source }),
            }),
          }),
        }),
      );
    });

    it.each([null, 'message-0'])(
      'keeps the suspension when the prompt did not ask about it (%s)',
      async (reviewed) => {
        const { review, conversation, update } = await run(
          {},
          { metadata: pendingMarker(), card: suspendedCard(), reviewed },
        );
        expect(review).toBe('suspended');
        expect(conversation.metadata).toEqual(pendingMarker());
        expect(update).not.toHaveBeenCalled();
      },
    );

    it('confirms a suspected refusal the agent proposes to close', async () => {
      const { review, conversation } = await run(
        { close_reason: 'lost' },
        { metadata: pendingMarker(), card: suspendedCard() },
      );
      expect(review).toBe('confirmed');
      expect(conversation.metadata).toMatchObject({
        leadflowOutreachStopped: {
          source: 'refusal_recognized',
          awaitingAgent: false,
          sourceMessageId: 'message-1',
          closeReason: 'lost',
        },
      });
    });

    it('gives the cadence back when only an offer was refused', async () => {
      const { review, conversation, card, update } = await run(
        {},
        { metadata: pendingMarker(), card: suspendedCard() },
      );
      expect(review).toBe('released');
      expect(conversation.metadata).not.toHaveProperty(
        'leadflowOutreachStopped',
      );
      expect(card.followMode).toBe('automatic');
      expect(card.followMessage).toBe('novo');
      expect(update).toHaveBeenCalledWith(
        'opp-1',
        expect.objectContaining({ followMode: 'automatic' }),
      );
    });

    it.each([
      ['the agent hands off', { handoff: true }],
      ['the close reason is unknown', { close_reason: 'whatever' }],
    ])('keeps contact suspended when %s', async (_label, proposal) => {
      const { review, conversation, card } = await run(proposal, {
        metadata: pendingMarker(),
        card: suspendedCard(),
      });
      expect(review).toBe('suspended');
      expect(conversation.metadata).toHaveProperty('leadflowOutreachStopped');
      expect(card.followMode).toBe('disabled');
    });

    it.each([
      ['is about something else', { close_reason: 'archived' }],
      [
        'does not cite the refusal',
        { close_reason: 'lost', evidence_refs: ['message:message-2'] },
      ],
    ])(
      'leaves the suspension provisional when the close %s',
      async (_label, proposal) => {
        const { review, conversation, update } = await run(proposal, {
          metadata: pendingMarker(),
          card: suspendedCard(),
        });
        expect(review).toBe('suspended');
        expect(conversation.metadata).toEqual(pendingMarker());
        expect(update).not.toHaveBeenCalled();
      },
    );

    it('does not overwrite a stop with new drafts', async () => {
      const { update } = await run(
        {},
        {
          metadata: {
            leadflowOutreachStopped: { source: 'handoff', decisionId: null },
          },
        },
      );
      expect(update).not.toHaveBeenCalled();
    });

    it('saves drafts on an ordinary decision', async () => {
      const { conversation, update } = await run({});
      expect(conversation.metadata).not.toHaveProperty(
        'leadflowOutreachStopped',
      );
      expect(update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ followMessage: 'novo' }),
      );
    });
  });

  describe('closing a confirmed refusal', () => {
    const run = async (content: string, sells = true, committed = false) => {
      const message = {
        id: 'message-1',
        direction: 'inbound',
        messageType: 'text',
        content,
      };
      const repository = {
        findOne: jest.fn().mockResolvedValue(message),
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => value),
        exists: jest.fn().mockResolvedValue(committed),
      };
      const manager = { getRepository: () => repository };
      const conversation = {
        id: 'c-1',
        tenantId: 't',
        workspaceId: 'w',
        opportunityId: 'opp-1',
        status: 'open',
        ownershipState: 'ai_active',
        ownershipVersion: 1,
        aiEnabled: true,
        qualificationStatus: 'qualified',
        metadata: {
          leadflowOutreachStopped: { sourceMessageId: 'message-1' },
        },
      };
      const commands = { recordCommercialRefusalWithinTransaction: jest.fn() };
      const service = serviceWith({});
      Object.assign(service, {
        config: { autoCrmEnabled: true },
        opportunityCommands: commands,
      });
      await (
        service as unknown as {
          closeConfirmedRefusal: (...args: unknown[]) => Promise<void>;
        }
      ).closeConfirmedRefusal(
        manager,
        conversation,
        { close_reason: 'lost' },
        { sells },
      );
      return { conversation, commands, repository };
    };

    it.each([
      ['Não tenho interesse.', 'commercial_refusal', 1],
      ['Não quero', 'lost', 0],
    ])(
      'closes on %j and marks the card lost only for the exact phrase',
      async (content, reason, lostCalls) => {
        const { conversation, commands } = await run(content);
        expect(conversation).toMatchObject({
          status: 'closed',
          ownershipState: 'closed',
          ownershipVersion: 2,
          aiEnabled: false,
          qualificationStatus: 'disqualified',
          qualificationReason: reason,
        });
        expect(
          commands.recordCommercialRefusalWithinTransaction,
        ).toHaveBeenCalledTimes(lostCalls);
      },
    );

    it('never disqualifies a lead with a commitment or a handoff', async () => {
      const { conversation, commands } = await run(
        'Não tenho interesse.',
        true,
        true,
      );
      expect(conversation).toMatchObject({
        status: 'resolved',
        qualificationStatus: 'qualified',
      });
      expect(
        commands.recordCommercialRefusalWithinTransaction,
      ).not.toHaveBeenCalled();
    });

    it('ends as resolved, never as a loss, for a role that does not sell', async () => {
      const { conversation, commands, repository } = await run(
        'Não tenho interesse.',
        false,
      );
      expect(conversation).toMatchObject({
        status: 'resolved',
        ownershipState: 'closed',
        aiEnabled: false,
        qualificationStatus: 'qualified',
      });
      expect(
        commands.recordCommercialRefusalWithinTransaction,
      ).not.toHaveBeenCalled();
      expect(repository.save).not.toHaveBeenCalled();
    });
  });

  describe('closing by disposition (§8A.3)', () => {
    const outcome = {
      kind: 'close',
      disposition: 'declined',
      closure: 'lost',
      lossReason: 'no_longer_interested',
      evidenceRef: 'message:message-1',
      live: true,
    } as const;
    const run = async (
      overrides: {
        outcome?: Record<string, unknown>;
        committed?: boolean;
        message?: unknown;
        qualificationStatus?: string;
        autoCrmEnabled?: boolean;
        crmResult?: 'marked' | 'unmarked' | 'protected';
      } = {},
    ) => {
      const message =
        'message' in overrides
          ? overrides.message
          : {
              id: 'message-1',
              direction: 'inbound',
              messageType: 'text',
              content: 'Podem me tirar da lista, não quero proposta nenhuma.',
            };
      const repository = {
        findOne: jest.fn().mockResolvedValue(message),
        create: jest.fn((value) => value),
        save: jest.fn(async (value) => value),
        exists: jest.fn().mockResolvedValue(overrides.committed ?? false),
      };
      const manager = { getRepository: () => repository };
      const conversation = {
        id: 'c-1',
        tenantId: 't',
        workspaceId: 'w',
        opportunityId: 'opp-1',
        status: 'open',
        ownershipState: 'ai_active',
        ownershipVersion: 1,
        aiEnabled: true,
        qualificationStatus: overrides.qualificationStatus ?? 'qualified',
        metadata: {},
      };
      const commands = {
        recordAgentDispositionLossWithinTransaction: jest
          .fn()
          .mockResolvedValue(overrides.crmResult ?? 'marked'),
      };
      const service = serviceWith({});
      Object.assign(service, {
        config: { autoCrmEnabled: overrides.autoCrmEnabled ?? true },
        opportunityCommands: commands,
      });
      const internals = service as unknown as {
        resolveDispositionClosure: (...args: unknown[]) => Promise<unknown>;
        closeByDisposition: (...args: unknown[]) => Promise<unknown>;
      };
      const merged = { ...outcome, ...overrides.outcome };
      const closure = await internals.resolveDispositionClosure(
        manager,
        conversation,
        merged,
      );
      const applied = await internals.closeByDisposition(
        manager,
        conversation,
        closure,
        merged,
        'decision-1',
      );
      return { conversation, commands, applied };
    };

    it('closes, disqualifies and marks the card lost with the catalog reason and a quoted note', async () => {
      const { conversation, commands, applied } = await run();
      expect(conversation).toMatchObject({
        status: 'closed',
        ownershipState: 'closed',
        ownershipVersion: 2,
        aiEnabled: false,
        qualificationStatus: 'disqualified',
        qualificationReason: 'no_longer_interested',
      });
      expect(applied).toEqual({
        closure: 'lost',
        lossReason: 'no_longer_interested',
        opportunityMarked: true,
      });
      expect(
        commands.recordAgentDispositionLossWithinTransaction,
      ).toHaveBeenCalledWith(
        expect.anything(),
        conversation,
        expect.objectContaining({
          messageId: 'message-1',
          reason: 'no_longer_interested',
          decisionId: 'decision-1',
          disposition: 'declined',
          note: expect.stringContaining('Encerrado pelo agente'),
        }),
      );
    });

    it('ends as resolved, never lost, for a role that does not sell', async () => {
      const { conversation, commands, applied } = await run({
        outcome: { closure: 'resolved' },
      });
      expect(conversation).toMatchObject({
        status: 'resolved',
        aiEnabled: false,
        qualificationStatus: 'qualified',
      });
      expect(applied).toMatchObject({ closure: 'resolved' });
      expect(
        commands.recordAgentDispositionLossWithinTransaction,
      ).not.toHaveBeenCalled();
    });

    it.each([
      ['a commitment or a handoff', { committed: true }],
      ['an internal contact', { qualificationStatus: 'internal' }],
      ['a message that is gone', { message: null }],
    ])('never loses the card of %s', async (_name, overrides) => {
      const { conversation, commands, applied } = await run(overrides);
      expect(conversation.status).toBe('resolved');
      expect(applied).toMatchObject({ closure: 'resolved' });
      expect(conversation.qualificationStatus).not.toBe('disqualified');
      expect(
        commands.recordAgentDispositionLossWithinTransaction,
      ).not.toHaveBeenCalled();
    });

    it('does not disqualify a contact whose card was won while the agent decided', async () => {
      const { conversation, applied } = await run({ crmResult: 'protected' });
      expect(conversation.status).toBe('resolved');
      expect(conversation.qualificationStatus).toBe('qualified');
      expect(applied).toEqual({
        closure: 'resolved',
        lossReason: 'no_longer_interested',
        opportunityMarked: false,
      });
    });

    it('still closes the conversation when the company turned CRM automation off', async () => {
      const { conversation, commands, applied } = await run({
        autoCrmEnabled: false,
      });
      expect(conversation.status).toBe('closed');
      expect(applied).toMatchObject({
        closure: 'lost',
        opportunityMarked: false,
      });
      expect(
        commands.recordAgentDispositionLossWithinTransaction,
      ).not.toHaveBeenCalled();
    });
  });

  describe('the goodbye after a live close', () => {
    const evaluate = (replyOnly: boolean, reply: string | null) => {
      const service = serviceWith({});
      Object.assign(service, {
        config: {
          pilotMode: true,
          autoReplyEnabled: true,
          autoCrmEnabled: true,
        },
      });
      const internals = service as unknown as {
        evaluateGovernedActions: (input: unknown) => Array<{
          actionType: string;
          outcome: string;
          reasonCode: string;
          ownershipVersion: number;
        }>;
      };
      return internals.evaluateGovernedActions({
        replyOnly,
        decisionId: 'decision-1',
        batch: { tenantId: 't', workspaceId: 'w' },
        // What the transaction hands over right after closing the thread.
        conversation: {
          id: 'c-1',
          ownershipState: 'closed',
          ownershipVersion: 5,
          qualificationStatus: 'disqualified',
        },
        channel: {
          id: 'ch-1',
          status: 'active',
          connectionStatus: 'connected',
          aiEnabled: true,
        },
        agentId: 'agent-1',
        agentVersionId: 'version-1',
        proposal: { reply },
        actionPlan: [
          {
            type: 'set_service',
            key: 'service',
            value: 'Tráfego pago',
            allowed: true,
          },
        ],
        promptVersion: 'p',
        modelVersion: 'm',
        companyContextPublished: true,
        companyContext: {},
        companyContextHash: 'hash',
        latestContext: true,
        latestInbound: {
          id: 'm-1',
          content: 'Não quero, obrigado.',
          occurredAt: new Date(),
        },
        recipientAllowed: true,
        humanRouteConfigured: true,
        opportunityDefaultsResolved: true,
        defaultPipelineId: null,
        initialStageId: null,
        canonicalIdentityResolved: true,
        activeOpportunityResolved: true,
      });
    };

    it('lets only the goodbye reply through, stamped with the closing version', () => {
      const actions = evaluate(true, 'Tudo bem, obrigado!');
      expect(actions.map((action) => action.actionType)).toEqual(['reply']);
      expect(actions[0]).toMatchObject({
        outcome: 'allowed',
        ownershipVersion: 5,
      });
    });

    it('sends nothing at all when there is no goodbye', () => {
      expect(evaluate(true, null)).toEqual([]);
    });

    it('without the flag a closed thread still blocks every action', () => {
      const actions = evaluate(false, 'Tudo bem, obrigado!');
      expect(actions.length).toBeGreaterThan(1);
      expect(actions.every((action) => action.outcome !== 'allowed')).toBe(
        true,
      );
    });
  });

  it('claims due batches with transactional SKIP LOCKED', async () => {
    const query = jest.fn().mockResolvedValue([]);
    const dataSource = {
      transaction: jest.fn(
        (callback: (manager: { query: typeof query }) => unknown) =>
          Promise.resolve(callback({ query })),
      ),
    };
    const service = serviceWith(dataSource);
    await expect(service.claimAndProcess('worker-a')).resolves.toBeNull();
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('FOR UPDATE SKIP LOCKED'),
    );
  });

  it('rejects malformed LLM output without applying effects', () => {
    const service = serviceWith({});
    expect(() =>
      service.assertValidProposal({ reply: 'missing fields' }),
    ).toThrow('decision_schema_invalid');
    expect(() =>
      service.assertValidProposal({
        schema_version: 1,
        reply: null,
        follow_text: null,
        follow_text_next_day: null,
        stage_name: null,
        tags: [],
        handoff: false,
        handoff_reason: null,
        agent_summary: 'safe',
        service: null,
        urgency: 'normal',
        close_reason: null,
      }),
    ).not.toThrow();
  });

  it('treats failed derivatives as partial while preserving an available original', () => {
    const service = serviceWith({});
    const original = { id: 'media', kind: 'audio', status: 'available' };
    const result = (
      service as unknown as {
        mediaPolicy: (media: unknown[], derivatives: unknown[]) => string;
      }
    ).mediaPolicy([original], [{ mediaAssetId: 'media', status: 'failed' }]);
    expect(result).toBe('partial');
    expect(original.status).toBe('available');
  });

  it('reads a PDF once, reuses the cached reading and passes an unreadable one as unreadable', async () => {
    const upsert = jest
      .fn<Promise<void>, [Record<string, unknown>]>()
      .mockResolvedValue(undefined);
    const readDocument = jest
      .fn()
      .mockResolvedValueOnce({
        text: 'OD -1,25',
        readable: true,
        provider: 'mock',
        model: 'm',
        usage: {},
        latencyMs: 1,
      })
      .mockRejectedValueOnce(
        Object.assign(new Error('provider_request_rejected'), {
          retryable: false,
        }),
      );
    const service = new InboxAgentRuntimeService(
      { getRepository: () => ({ upsert }) } as never,
      {
        getPrivateAsset: jest.fn().mockResolvedValue({
          body: Readable.from([Buffer.from('%PDF-1.7')]),
        }),
      } as never,
      { readDocument } as never,
      { maxImagesPerRun: 3, maxImageBytes: 1024 } as never,
      {} as never,
      {} as never,
      {} as never,
    );
    const pdf = (id: string, createdAt: string, byteSize = '8') => ({
      id,
      messageId: `m-${id}`,
      tenantId: 't',
      workspaceId: 'w',
      kind: 'document',
      status: 'available',
      mimeType: 'application/pdf',
      objectKey: `k-${id}`,
      checksum: `sum-${id}`,
      byteSize,
      createdAt: new Date(createdAt),
    });
    const media = [
      pdf('cached', '2026-12-01'),
      pdf('fresh', '2026-12-04'),
      pdf('rejected', '2026-12-03'),
      pdf('huge', '2026-12-02', '4096'),
      { ...pdf('word', '2026-12-05'), mimeType: 'application/msword' },
    ];
    const derivatives = [
      {
        mediaAssetId: 'cached',
        kind: 'vision',
        processorVersion: 'document-v1',
        assetChecksum: 'sum-cached',
        status: 'available',
        outcome: 'content',
        content: 'Receita de 10/2026',
      },
    ];
    const load = (items: unknown[], cache: unknown[]) =>
      (
        service as unknown as {
          loadDocumentReadings: (
            media: unknown[],
            derivatives: unknown[],
            client: {
              agencyClientId: string | null;
              companyContextId: string | null;
            },
          ) => Promise<Array<Record<string, unknown>>>;
        }
      ).loadDocumentReadings(items, cache, {
        agencyClientId: null,
        companyContextId: null,
      });

    const readings = await load(media, derivatives);

    // Most recent first, capped at maxImagesPerRun: "cached" is left out.
    expect(
      readings.map(({ assetId, outcome, text }) => ({
        assetId,
        outcome,
        text,
      })),
    ).toEqual([
      { assetId: 'fresh', outcome: 'content', text: 'OD -1,25' },
      { assetId: 'rejected', outcome: 'unreadable', text: '' },
      { assetId: 'huge', outcome: 'unreadable', text: '' },
    ]);
    expect(readings[0]).toMatchObject({
      evidenceRef: 'document:fresh',
      messageEvidenceRef: 'message:m-fresh',
      kind: 'document_reading',
    });
    expect(readDocument).toHaveBeenCalledTimes(2);
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0][0]).toMatchObject({
      mediaAssetId: 'fresh',
      kind: 'vision',
      processorVersion: 'document-v1',
      assetChecksum: 'sum-fresh',
      outcome: 'content',
    });

    await expect(
      load([pdf('cached', '2026-12-01')], derivatives),
    ).resolves.toMatchObject([
      { assetId: 'cached', text: 'Receita de 10/2026' },
    ]);
    expect(readDocument).toHaveBeenCalledTimes(2);
  });

  it('orders equal and out-of-order timestamps deterministically', () => {
    const at = new Date('2026-07-17T12:00:00.000Z');
    const messages = [
      {
        id: 'c',
        occurredAt: new Date(at.getTime() + 1000),
        providerSequence: null,
      },
      { id: 'b', occurredAt: at, providerSequence: '2' },
      { id: 'a', occurredAt: at, providerSequence: '1' },
    ] as never;
    expect(orderContextMessages(messages).map((item) => item.id)).toEqual([
      'a',
      'b',
      'c',
    ]);
  });

  it('associates an available transcription with its audio message', () => {
    const occurredAt = new Date('2026-07-21T12:00:00.000Z');
    const projected = projectConversationEvidence(
      [
        {
          id: 'message-1',
          direction: 'inbound',
          senderType: 'contact',
          messageType: 'media',
          content: '[audio]',
          occurredAt,
          providerSequence: '1',
        },
      ] as never,
      [
        {
          id: 'asset-1',
          messageId: 'message-1',
          kind: 'audio',
          status: 'available',
        },
      ] as never,
      [
        {
          mediaAssetId: 'asset-1',
          kind: 'transcription',
          status: 'available',
          outcome: 'content',
          content: 'Quero marcar uma conversa.',
          language: 'pt',
        },
      ] as never,
    );

    expect(projected.transcriptions[0]).toMatchObject({
      messageId: 'message-1',
      messageEvidenceRef: 'message:message-1',
      text: 'Quero marcar uma conversa.',
    });
    expect(projected.messages[0].media[0].transcription).toMatchObject({
      evidenceRef: 'transcription:asset-1',
      outcome: 'content',
    });
  });

  it('detects appointment handoff modes from apps or conversion goals', () => {
    expect(
      isAppointmentHandoffMode({
        recommendedApps: [{ key: 'appointments', recommended: true }],
        conversionGoals: {},
      } as never),
    ).toBe(true);
    expect(
      isAppointmentHandoffMode({
        recommendedApps: [],
        conversionGoals: { primary: 'Agendar diagnóstico' },
      } as never),
    ).toBe(true);
  });

  it('accepts scheduling language without inventing a concrete availability', () => {
    expect(
      factualReplyIsSupported(
        'Posso encaminhar seu pedido de agendamento. Qual período funciona melhor?',
        '{}',
      ),
    ).toBe(true);
    expect(
      factualReplyIsSupported(
        'Temos horário disponível às 14h. Posso confirmar?',
        '{}',
      ),
    ).toBe(false);
  });

  it('lets a plain answer quote a registered price, and only that one', () => {
    const context = JSON.stringify({ price: 'R$ 174,93' }).toLowerCase();
    expect(
      factualReplyIsSupported(
        'O frasco sai por R$174,93. A equipe continua por aqui.',
        context,
      ),
    ).toBe(true);
    expect(factualReplyIsSupported('O frasco sai por R$ 99,90.', context)).toBe(
      false,
    );
  });

  it('lets a reply cite the times the server listed, and only those (AG7)', () => {
    const listed = JSON.stringify({
      agendaSlots: [
        'segunda-feira, 21/12 às 9h',
        'terça-feira, 22/12 às 14h30',
      ],
    }).toLowerCase();
    expect(
      factualReplyIsSupported(
        'Tenho segunda-feira, 21/12 às 9h ou terça-feira, 22/12 às 14h30. Qual prefere?',
        listed,
      ),
    ).toBe(true);
    expect(
      factualReplyIsSupported(
        'Tenho quarta-feira, 23/12 às 10h. Qual prefere?',
        listed,
      ),
    ).toBe(false);
  });

  it('publishes runtime transitions with retry-safe batch identity', async () => {
    const recordTransition = jest.fn().mockResolvedValue({ kind: 'applied' });
    const service = serviceWith({}, { recordTransition });

    await (
      service as unknown as {
        publishOperationalStatus(
          batch: Record<string, unknown>,
          agentId: string,
          status: RoomAgentOperationalStatus,
          phase: string,
        ): Promise<void>;
      }
    ).publishOperationalStatus(
      {
        id: 'batch-1',
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        attemptCount: 2,
      },
      'agent-1',
      RoomAgentOperationalStatus.HandlingConversation,
      'processing_started',
    );

    expect(recordTransition).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: 'agent-1',
        nextStatus: RoomAgentOperationalStatus.HandlingConversation,
        source: RoomOperationalSource.AgentRuntime,
        sourceEventId: 'inbox-batch:batch-1:attempt:2:processing_started',
        reasonCode: 'inbox_processing_started',
      }),
    );
  });
});

describe('ConversationOwnershipService send gate', () => {
  it('blocks an AI response created before human takeover', async () => {
    const findOneBy = jest.fn().mockResolvedValue({
      ownershipState: 'human_active',
      aiEnabled: false,
      ownershipVersion: 2,
    });
    const service = new ConversationOwnershipService({
      getRepository: () => ({ findOneBy }),
    } as never);
    await expect(
      service.assertAiCanSend({
        tenantId: 't',
        workspaceId: 'w',
        conversationId: 'c',
        ownershipVersion: 1,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(findOneBy).toHaveBeenCalledWith(
      expect.objectContaining({ ownershipVersion: 1 }),
    );
  });
});
