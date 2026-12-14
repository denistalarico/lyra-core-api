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

  describe('persisting follow-up at decision time', () => {
    const run = async (
      proposal: Record<string, unknown>,
      content: string,
      metadata: Record<string, unknown> = {},
      previousOutbound: string | null = null,
    ) => {
      const card = {
        id: 'opp-1',
        tenantId: 't',
        workspaceId: 'w',
        followMode: 'automatic',
        followMessage: 'Oi, tudo bem?',
        metadata: {
          followUp: { texts: { d0: 'Oi, tudo bem?', d1: 'Passando de novo', source: 'agent' } },
        },
      };
      const repository = {
        createQueryBuilder: jest.fn().mockReturnThis(),
        setFindOptions: jest.fn().mockReturnThis(),
        setLock: jest.fn().mockReturnThis(),
        getMany: jest.fn().mockResolvedValue([card]),
        update: jest.fn(),
        findOne: jest
          .fn()
          .mockResolvedValue(
            previousOutbound ? { id: 'out-1', content: previousOutbound } : null,
          ),
      };
      const manager = { getRepository: () => repository };
      const conversation = { id: 'c-1', tenantId: 't', workspaceId: 'w', metadata };
      const service = serviceWith({});
      await (
        service as unknown as {
          persistDecisionFollowUp: (...args: unknown[]) => Promise<void>;
        }
      ).persistDecisionFollowUp(
        manager,
        conversation,
        card,
        { follow_text: 'novo', follow_text_next_day: 'novo 2', ...proposal },
        { id: 'message-1', messageType: 'text', content },
        'decision-1',
      );
      return { conversation, update: repository.update };
    };

    it.each([
      [{ handoff: true }, 'Quero falar com alguém', 'handoff'],
      [{ close_reason: 'lost' }, 'Sem mais por aqui', 'close_proposed'],
      [{}, 'Não, obrigado, não preciso.', 'refusal_recognized'],
    ])('disables follow-up immediately for %s and %j', async (proposal, content, source) => {
      const { conversation, update } = await run(proposal, content);
      expect(conversation.metadata).toMatchObject({
        leadflowOutreachStopped: { source, decisionId: 'decision-1' },
      });
      expect(update).toHaveBeenCalledWith('opp-1', expect.objectContaining({
        followMode: 'disabled',
        followMessage: null,
        nextFollowUpAt: null,
        metadata: {
          followUp: expect.objectContaining({
            texts: { d0: null, d1: null, source: 'agent' },
            stopped: expect.objectContaining({ reason: source, decisionId: 'decision-1' }),
          }),
        },
      }));
    });

    it('keeps the cadence when a short "no" answers an offer', async () => {
      const { conversation } = await run(
        {},
        'Não quero',
        {},
        'Quer adicionar uma bebida?',
      );
      expect(conversation.metadata).not.toHaveProperty('leadflowOutreachStopped');
    });

    it('does not overwrite the stop with new drafts', async () => {
      const { update } = await run({}, 'Certo', {
        leadflowOutreachStopped: { source: 'refusal_recognized', decisionId: null },
      });
      expect(update).not.toHaveBeenCalled();
    });

    it('keeps saving drafts after the lead refuses only one offer', async () => {
      const { conversation, update } = await run({}, 'Não quero esse sabor');
      expect(conversation.metadata).not.toHaveProperty('leadflowOutreachStopped');
      expect(update).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ followMessage: 'novo' }),
      );
      expect(update.mock.calls[0][1]).not.toHaveProperty('followMode');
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
          ) => Promise<Array<Record<string, unknown>>>;
        }
      ).loadDocumentReadings(items, cache);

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
