/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-return */
import type { TimerFireEnvelope } from '../scheduler';
import type { LeadFlowJsonValue } from '../types/leadflow-automation.types';
import { LeadFlowAutomationStatus } from '../enums/leadflow-automation-status.enum';
import { LeadFlowFollowupTimerConsumer } from './leadflow-followup-timer.consumer';

describe('LeadFlowFollowupTimerConsumer', () => {
  const register = jest.fn();
  const schedule = jest.fn();
  const gateEvaluate = jest.fn();
  const send = jest.fn();
  const automationsFindOne = jest.fn();
  const conversationsFindOne = jest.fn();
  const messagesFindOne = jest.fn();
  const messagesExist = jest.fn();
  const outboxInsert = jest.fn();
  const outboxCreate = jest.fn((value) => value);
  const opportunitiesFindOne = jest.fn();
  const opportunitiesUpdate = jest.fn();
  const inboxSettingsFindOne = jest.fn();
  const inboxChannelsFindOne = jest.fn();
  const publish = jest.fn();
  const resolveHandoffRecipients = jest.fn();
  const agentsFindOne = jest.fn();
  const linkedSmsReplied = jest.fn();
  const markLost = jest.fn();
  const conversationsFind = jest.fn();
  const messagesFind = jest.fn();
  const linkedSmsQuery = {
    innerJoin: () => linkedSmsQuery,
    where: () => linkedSmsQuery,
    andWhere: () => linkedSmsQuery,
    getExists: linkedSmsReplied,
  };

  const consumer = new LeadFlowFollowupTimerConsumer(
    { register } as never,
    { schedule } as never,
    { evaluate: gateEvaluate } as never,
    { execute: send } as never,
    { findOne: automationsFindOne } as never,
    { findOne: conversationsFindOne, find: conversationsFind } as never,
    {
      findOne: messagesFindOne,
      find: messagesFind,
      exist: messagesExist,
      createQueryBuilder: () => linkedSmsQuery,
    } as never,
    { insert: outboxInsert, create: outboxCreate } as never,
    { findOne: opportunitiesFindOne, update: opportunitiesUpdate } as never,
    { findOne: inboxSettingsFindOne } as never,
    { findOne: inboxChannelsFindOne } as never,
    { publish } as never,
    { resolveHandoffRecipients } as never,
    { findOne: agentsFindOne } as never,
    { execute: markLost } as never,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    automationsFindOne.mockResolvedValue({
      id: 'automation-1',
      contextType: 'client',
      agencyClientId: 'client-1',
      companyContextId: 'company-a',
      recipeKey: 'followup_idle_lead',
      status: LeadFlowAutomationStatus.Active,
      publishedVersionId: 'version-1',
    });
    conversationsFindOne.mockResolvedValue({
      id: 'conversation-1',
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      contextType: 'client',
      agencyClientId: 'client-1',
      companyContextId: 'company-a',
      scopeKind: 'company',
      opportunityId: 'opportunity-1',
      status: 'open',
      ownershipState: 'ai_active',
      ownershipVersion: 3,
      aiEnabled: true,
    });
    messagesExist.mockResolvedValue(false);
    messagesFindOne.mockResolvedValue(null);
    agentsFindOne.mockResolvedValue(null);
    inboxSettingsFindOne.mockResolvedValue({
      businessHours: { enabled: false },
    });
    gateEvaluate.mockResolvedValue({ allowed: true });
    send.mockResolvedValue({
      status: 'confirmed',
      effectConfirmed: true,
      reference: 'message-2',
    });
    schedule.mockResolvedValue({ timerId: 'timer-2' });
    publish.mockResolvedValue({
      status: 'processed',
      notificationId: 'notification-1',
      recipientUserIds: ['user-owner'],
      channelResults: [],
    });
    resolveHandoffRecipients.mockResolvedValue(['user-route']);
    linkedSmsReplied.mockResolvedValue(false);
  });

  it('registers itself as the named timer consumer', () => {
    consumer.onModuleInit();
    expect(register).toHaveBeenCalledWith(consumer);
  });

  it('stops a scheduled follow-up after a commercial refusal even with reply and handoff stops disabled', async () => {
    conversationsFindOne.mockResolvedValueOnce({
      id: 'conversation-1',
      status: 'open',
      ownershipState: 'human_active',
      qualificationStatus: 'disqualified',
      qualificationReason: 'commercial_refusal',
    });
    const envelope = deliveryEnvelope();
    envelope.payload.stopIfReplied = false;
    envelope.payload.stopIfHandoff = false;

    await consumer.handleTimer(envelope);

    expect(send).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it.each([
    [false, 1],
    [true, 0],
  ])(
    'with stopIfReplied=%s, holds a timer %i time(s) while a refusal is under review',
    async (stopIfReplied, holds) => {
      const envelope = deliveryEnvelope();
      envelope.payload.stopIfReplied = stopIfReplied;
      envelope.payload.opportunityId = 'opportunity-1';
      opportunitiesFindOne.mockResolvedValue({
        id: 'opportunity-1',
        status: 'open',
        followMode: 'disabled',
        metadata: {
          followUp: {
            stopped: {
              reason: 'refusal_recognized',
              awaitingAgent: true,
              at: envelope.firedAt,
            },
          },
        },
      });

      await consumer.handleTimer(envelope);

      expect(send).not.toHaveBeenCalled();
      expect(schedule).toHaveBeenCalledTimes(holds);
      if (!holds) return;

      // Held again and again, the key must stay distinct from the timer being
      // processed and inside the column.
      let timerKey = `followup:${'a'.repeat(36)}:${'b'.repeat(36)}:${envelope.firedAt}:d7`;
      for (let minute = 15; minute <= 120; minute += 15) {
        const firedAt = new Date(
          Date.parse(envelope.firedAt) + minute * 60_000,
        ).toISOString();
        await consumer.handleTimer({ ...envelope, timerKey, firedAt });
        const [{ timerKey: next }] = schedule.mock.calls.at(-1) as [
          { timerKey: string },
        ];
        expect(next).not.toBe(timerKey);
        expect(next.length).toBeLessThanOrEqual(180);
        timerKey = next;
      }
    },
  );

  it('marks every cadence send so the transport rechecks the stop', async () => {
    await consumer.handleTimer(deliveryEnvelope());

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ outreach: true }),
      }),
    );
  });

  it('drops an already armed timer of a Support conversation (D27)', async () => {
    conversationsFindOne.mockResolvedValueOnce({
      id: 'conversation-1',
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      status: 'open',
      ownershipState: 'ai_active',
      assignedAgentId: 'agent-1',
    });
    agentsFindOne.mockResolvedValue({ id: 'agent-1', type: 'support' });

    await consumer.handleTimer(deliveryEnvelope());

    expect(send).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it.each(['refusal_recognized', 'handoff', 'close_proposed'])(
    'stops an already armed timer after %s even while the conversation is open',
    async (source) => {
      conversationsFindOne.mockResolvedValueOnce({
        id: 'conversation-1',
        status: 'open',
        ownershipState: 'ai_active',
        metadata: {
          leadflowOutreachStopped: {
            at: '2026-07-26T12:05:00.000Z',
            source,
            decisionId: source === 'refusal_recognized' ? null : 'decision-1',
          },
        },
      });
      const envelope = deliveryEnvelope();
      envelope.payload.stopIfReplied = false;
      envelope.payload.stopIfHandoff = false;

      await consumer.handleTimer(envelope);

      expect(send).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
    },
  );

  it.each(['refusal_recognized', 'handoff', 'close_proposed'])(
    'rechecks %s recorded while preparing a follow-up for delivery',
    async (source) => {
      const open = {
        id: 'conversation-1',
        status: 'open',
        ownershipState: 'ai_active',
      };
      conversationsFindOne.mockResolvedValueOnce(open).mockResolvedValueOnce({
        ...open,
        metadata: {
          leadflowOutreachStopped: {
            at: '2026-07-26T12:05:00.000Z',
            source,
            decisionId: source === 'refusal_recognized' ? null : 'decision-1',
          },
        },
      });
      await consumer.handleTimer(deliveryEnvelope());

      expect(conversationsFindOne).toHaveBeenCalledTimes(2);
      expect(send).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
    },
  );

  it.each([
    { qualificationStatus: 'non_lead' },
    { metadata: { blocked: true } },
  ])('stops an already armed timer for %j', async (patch) => {
    conversationsFindOne.mockResolvedValueOnce({
      id: 'conversation-1',
      status: 'open',
      ownershipState: 'paused',
      metadata: {},
      ...patch,
    });
    const envelope = deliveryEnvelope();
    envelope.payload.stopIfReplied = false;
    envelope.payload.stopIfHandoff = false;

    await consumer.handleTimer(envelope);

    expect(send).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('does not emit conversation.idle once outreach was stopped', async () => {
    conversationsFindOne.mockResolvedValueOnce({
      id: 'conversation-1',
      status: 'open',
      ownershipState: 'ai_active',
      metadata: {
        leadflowOutreachStopped: {
          at: '2026-07-26T12:05:00.000Z',
          source: 'handoff',
          decisionId: 'decision-1',
        },
      },
    });
    messagesFindOne.mockResolvedValue({
      id: 'message-1',
      direction: 'outbound',
      occurredAt: new Date('2026-07-26T12:00:00.000Z'),
    });

    await consumer.handleTimer(idleEnvelope());

    expect(outboxInsert).not.toHaveBeenCalled();
  });

  it('emits conversation.idle only while the baseline is still latest', async () => {
    messagesFindOne.mockResolvedValue({
      id: 'message-1',
      direction: 'outbound',
      occurredAt: new Date('2026-07-26T12:00:00.000Z'),
    });
    await consumer.handleTimer(idleEnvelope());
    expect(conversationsFindOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          agencyClientId: 'client-1',
          companyContextId: 'company-a',
          scopeKind: 'company',
        }),
      }),
    );
    expect(outboxInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'leadflow.inbox.conversation.idle',
        payload: expect.objectContaining({
          automationId: 'automation-1',
          baselineMessageId: 'message-1',
        }),
      }),
    );
  });

  it('cancels the idle signal when a newer interaction exists', async () => {
    messagesFindOne.mockResolvedValue({
      id: 'message-new',
      direction: 'inbound',
      occurredAt: new Date('2026-07-26T13:00:00.000Z'),
    });
    await consumer.handleTimer(idleEnvelope());
    expect(outboxInsert).not.toHaveBeenCalled();
  });

  it('treats a duplicate idle outbox event as an idempotent retry', async () => {
    messagesFindOne.mockResolvedValue({
      id: 'message-1',
      direction: 'outbound',
      occurredAt: new Date('2026-07-26T12:00:00.000Z'),
    });
    outboxInsert.mockRejectedValueOnce(
      Object.assign(new Error('duplicate'), { code: '23505' }),
    );
    await expect(consumer.handleTimer(idleEnvelope())).resolves.toBeUndefined();
  });

  it('stops a due follow-up when the lead replied after the baseline', async () => {
    messagesExist.mockResolvedValue(true);
    await consumer.handleTimer(deliveryEnvelope());
    expect(send).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('stops a conversation follow-up when its linked opportunity is manual', async () => {
    opportunitiesFindOne.mockResolvedValue({
      id: 'opportunity-1',
      agencyClientId: 'client-1',
      companyContextId: 'company-a',
      scopeKind: 'company',
      status: 'open',
      autonomyMode: 'manual',
      stageId: 'stage-1',
      inboxConversationId: 'conversation-1',
      rowVersion: 4,
    });
    const envelope = deliveryEnvelope() as {
      payload: Record<string, unknown>;
    };
    envelope.payload.opportunityId = 'opportunity-1';

    await consumer.handleTimer(envelope as never);
    expect(opportunitiesFindOne).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          agencyClientId: 'client-1',
          companyContextId: 'company-a',
          scopeKind: 'company',
        }),
      }),
    );
    expect(send).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('stops an old sequence after a newer human outbound message', async () => {
    messagesFindOne.mockResolvedValue({
      id: 'message-human',
      occurredAt: new Date('2026-07-26T14:00:00.000Z'),
      metadata: {},
    });
    await consumer.handleTimer(deliveryEnvelope());
    expect(send).not.toHaveBeenCalled();
    expect(schedule).not.toHaveBeenCalled();
  });

  it('keeps the sequence after a prior send from the same automation', async () => {
    messagesFindOne.mockResolvedValue({
      id: 'message-followup-1',
      occurredAt: new Date('2026-07-27T12:00:00.000Z'),
      metadata: { automationId: 'automation-1' },
    });
    await consumer.handleTimer(deliveryEnvelope());
    expect(send).toHaveBeenCalled();
  });

  it('sends once and schedules the next D+N attempt after confirmation', async () => {
    await consumer.handleTimer(deliveryEnvelope());
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        actionKey: 'send_message',
        idempotencyKey: expect.stringMatching(/^followup:/),
      }),
    );
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        timerKey: expect.stringContaining(':2'),
        payload: expect.objectContaining({ attemptIndex: 1 }),
      }),
    );
  });

  it('allows WhatsApp text inside the rolling window without a template', async () => {
    // In order: the last agent reply (D27), then the two window lookups.
    messagesFindOne.mockResolvedValueOnce(null);
    messagesFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'inbound-1',
      occurredAt: new Date('2026-07-27T11:30:00.000Z'),
    });
    const envelope = deliveryEnvelope() as {
      payload: Record<string, unknown>;
    };
    envelope.payload.templateRef = null;
    envelope.payload.followupSteps = [
      {
        stepKey: 'd1',
        delayMinutes: 1440,
        channels: [
          {
            channel: 'whatsapp',
            enabled: true,
            outsideWindowEnabled: false,
            connectionRef: 'channel-1',
          },
        ],
      },
    ];

    await consumer.handleTimer(envelope as never);

    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          channel: 'whatsapp',
          templateRef: null,
        }),
      }),
    );
  });

  it('records a template-required skip without cancelling the next step', async () => {
    const envelope = deliveryEnvelope() as {
      payload: Record<string, unknown>;
    };
    envelope.payload.templateRef = null;
    envelope.payload.followupSteps = [
      {
        stepKey: 'd1',
        delayMinutes: 1440,
        channels: [
          {
            channel: 'whatsapp',
            enabled: true,
            outsideWindowEnabled: true,
            connectionRef: 'channel-1',
          },
        ],
      },
      {
        stepKey: 'd3',
        delayMinutes: 4320,
        channels: [
          {
            channel: 'whatsapp',
            enabled: true,
            outsideWindowEnabled: false,
            connectionRef: 'channel-1',
          },
        ],
      },
    ];

    await consumer.handleTimer(envelope as never);

    expect(send).not.toHaveBeenCalled();
    expect(outboxInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        eventName: 'leadflow.automations.followup.channel_result',
        payload: expect.objectContaining({
          stepKey: 'd1',
          channel: 'whatsapp',
          result: 'skipped_template_required',
        }),
      }),
    );
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({ attemptIndex: 1 }),
      }),
    );
  });

  it('keeps other channels independent when one is unavailable', async () => {
    // In order: the last agent reply (D27), then the two window lookups.
    messagesFindOne.mockResolvedValueOnce(null);
    messagesFindOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      id: 'inbound-1',
      occurredAt: new Date('2026-07-27T11:30:00.000Z'),
    });
    send
      .mockResolvedValueOnce({
        status: 'confirmed',
        effectConfirmed: true,
        reference: 'message-1',
      })
      .mockResolvedValueOnce({
        status: 'unavailable',
        effectConfirmed: false,
        errorCode: 'followup_channel_transport_unavailable',
      });
    const envelope = deliveryEnvelope() as {
      payload: Record<string, unknown>;
    };
    envelope.payload.followupSteps = [
      {
        stepKey: 'd1',
        delayMinutes: 1440,
        channels: [
          {
            channel: 'whatsapp',
            enabled: true,
            outsideWindowEnabled: false,
          },
          {
            channel: 'webchat',
            enabled: true,
            outsideWindowEnabled: false,
          },
        ],
      },
    ];

    await consumer.handleTimer(envelope as never);

    expect(send).toHaveBeenCalledTimes(2);
    expect(outboxInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        payload: expect.objectContaining({
          channel: 'webchat',
          result: 'skipped_channel_unavailable',
        }),
      }),
    );
  });

  it('honors the kill switch again when the timer fires', async () => {
    gateEvaluate.mockResolvedValue({
      allowed: false,
      reason: 'execution_disabled',
    });
    await consumer.handleTimer(deliveryEnvelope());
    expect(send).not.toHaveBeenCalled();
  });

  describe('the canonical cadence', () => {
    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-07-27T12:00:00.000Z'));
    });
    afterEach(() => jest.useRealTimers());

    /** A chain of the named plan, on a card with a follow-up mode. */
    function canonicalEnvelope(
      followUp: Record<string, unknown> = {},
      plan?: LeadFlowJsonValue,
    ) {
      opportunitiesFindOne.mockResolvedValue({
        id: 'opportunity-1',
        status: 'open',
        autonomyMode: 'automatic',
        stageId: 'stage-1',
        inboxConversationId: 'conversation-1',
        rowVersion: 4,
        followMode: 'automatic',
        followMessage: null,
        metadata: {},
        ...followUp,
      });
      conversationsFindOne.mockResolvedValue({
        id: 'conversation-1',
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        agencyClientId: 'client-1',
        companyContextId: 'company-a',
        scopeKind: 'company',
        opportunityId: 'opportunity-1',
        channelId: 'channel-1',
        status: 'open',
        ownershipState: 'ai_active',
        ownershipVersion: 3,
        aiEnabled: true,
      });
      inboxChannelsFindOne.mockResolvedValue({
        id: 'channel-1',
        type: 'whatsapp',
      });
      // No outbound after the baseline, and an inbound recent enough that the
      // messaging window is still open — which is what D+0 and D+1 assume.
      // Answering by query rather than by call order: a queued `once` that a
      // test does not consume leaks into the next one.
      messagesFindOne.mockImplementation(
        (query: { where?: { direction?: string } }) =>
          Promise.resolve(
            query?.where?.direction === 'inbound'
              ? {
                  id: 'inbound-1',
                  occurredAt: new Date('2026-07-27T09:00:00.000Z'),
                }
              : null,
          ),
      );
      const envelope = deliveryEnvelope();
      envelope.payload.baselineAt = '2026-07-27T09:00:00.000Z';
      envelope.payload.templateRef = null;
      envelope.payload.automationRecipeKey = 'followup_idle_lead';
      envelope.payload.opportunityId = 'opportunity-1';
      envelope.payload.respectBusinessHours = false;
      envelope.payload.stepKey = 'd0';
      envelope.payload.followupSteps = plan ?? [
        { stepKey: 'd0', enabled: true, delayMinutes: 180, channels: [] },
        { stepKey: 'd1', enabled: true, delayMinutes: 1320, channels: [] },
      ];
      return envelope;
    }

    it('answers on the connection the lead already used', async () => {
      // The attempt carries no channel of its own: offering the choice is what
      // would let a lead who wrote on Instagram be answered on WhatsApp.
      await consumer.handleTimer(canonicalEnvelope());

      expect(inboxChannelsFindOne).toHaveBeenCalled();
      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            channel: 'whatsapp',
            connectionRef: 'channel-1',
          }),
        }),
      );
    });

    it('says what the agent proposed for this attempt', async () => {
      await consumer.handleTimer(
        canonicalEnvelope({
          followMessage: 'Consegue me dizer se o horário serve?',
          metadata: {
            followUp: {
              texts: { d1: 'Ontem falamos do orçamento — seguimos?' },
            },
          },
        }),
      );

      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            text: 'Consegue me dizer se o horário serve?',
          }),
        }),
      );
    });

    it('records on the card which attempt went out', async () => {
      // The channel-result event is the log; the board needs state it can read
      // without replaying anything.
      await consumer.handleTimer(canonicalEnvelope());

      expect(opportunitiesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'opportunity-1' }),
        expect.objectContaining({
          metadata: expect.objectContaining({
            followUp: expect.objectContaining({
              attempts: [
                expect.objectContaining({
                  stepKey: 'd0',
                  result: 'sent',
                  channel: 'whatsapp',
                  runId: 'timer-delivery',
                }),
              ],
            }),
          }),
        }),
      );
    });

    it('stops for a lead who asked to stop receiving messages', async () => {
      // The reactivation recipe used to be the only one honouring this, and it
      // was retired. A follow-up is automated outbound like any other.
      const envelope = canonicalEnvelope();
      conversationsFindOne.mockResolvedValue({
        id: 'conversation-1',
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        opportunityId: 'opportunity-1',
        channelId: 'channel-1',
        status: 'open',
        ownershipState: 'ai_active',
        ownershipVersion: 3,
        aiEnabled: true,
        metadata: {
          leadflowOutboundOptOut: {
            status: 'opted_out',
            recordedAt: '2026-07-26T10:00:00.000Z',
            source: 'inbound_keyword',
            sourceMessageId: 'message-9',
          },
        },
      });

      await consumer.handleTimer(envelope);

      expect(send).not.toHaveBeenCalled();
      expect(opportunitiesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'opportunity-1' }),
        expect.objectContaining({
          metadata: expect.objectContaining({
            followUp: expect.objectContaining({
              attempts: [
                expect.objectContaining({
                  result: 'skipped_contact_opt_out',
                }),
              ],
            }),
          }),
        }),
      );
    });

    it('records why an attempt did not go out', async () => {
      await consumer.handleTimer(
        canonicalEnvelope({
          followMode: 'manual',
          metadata: {
            followUp: {
              steps: [
                {
                  stepKey: 'd0',
                  enabled: true,
                  delayMinutes: 180,
                  channels: [],
                },
              ],
            },
          },
        }),
      );

      expect(opportunitiesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'opportunity-1' }),
        expect.objectContaining({
          metadata: expect.objectContaining({
            followUp: expect.objectContaining({
              attempts: [
                expect.objectContaining({
                  result: 'skipped_message_unavailable',
                }),
              ],
            }),
          }),
        }),
      );
    });

    it('stops for a card whose follow-up was switched off', async () => {
      await consumer.handleTimer(canonicalEnvelope({ followMode: 'disabled' }));

      expect(send).not.toHaveBeenCalled();
      expect(schedule).not.toHaveBeenCalled();
      expect(opportunitiesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'opportunity-1' }),
        { nextFollowUpAt: null },
      );
    });

    it('runs the card own plan when the card is manual', async () => {
      const envelope = canonicalEnvelope({
        followMode: 'manual',
        metadata: {
          followUp: {
            steps: [
              {
                stepKey: 'd0',
                enabled: true,
                delayMinutes: 180,
                channels: [],
              },
            ],
            texts: { d0: 'Escrito à mão' },
          },
        },
      });

      await consumer.handleTimer(envelope);

      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ text: 'Escrito à mão' }),
        }),
      );
      // The manual plan has one attempt, so the chain ends here rather than
      // continuing into the automation's D+1.
      expect(schedule).not.toHaveBeenCalled();
    });

    it('never borrows the default copy for a manual card', async () => {
      await consumer.handleTimer(
        canonicalEnvelope({
          followMode: 'manual',
          metadata: {
            followUp: {
              steps: [
                {
                  stepKey: 'd0',
                  enabled: true,
                  delayMinutes: 180,
                  channels: [],
                },
              ],
            },
          },
        }),
      );

      expect(send).not.toHaveBeenCalled();
      expect(outboxInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            result: 'skipped_message_unavailable',
          }),
        }),
      );
    });

    it('hands over to the next attempt by name, and dates the card', async () => {
      const envelope = canonicalEnvelope();
      await consumer.handleTimer(envelope);

      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({
          timerKey: expect.stringContaining(':d1'),
          payload: expect.objectContaining({ stepKey: 'd1', attemptIndex: 1 }),
        }),
      );
      expect(opportunitiesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'opportunity-1' }),
        { nextFollowUpAt: new Date('2026-07-28T07:00:00.000Z') },
      );
    });

    it('skips an attempt switched off mid-chain instead of ending there', async () => {
      const envelope = canonicalEnvelope({}, [
        { stepKey: 'd0', enabled: false, delayMinutes: 180, channels: [] },
        {
          stepKey: 'd7',
          enabled: true,
          delayMinutes: 10080,
          channels: [{ channel: 'whatsapp', enabled: true }],
        },
      ]);

      await consumer.handleTimer(envelope);

      expect(send).not.toHaveBeenCalled();
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ stepKey: 'd7' }),
        }),
      );
    });
  });

  describe('Instagram and Messenger (IX2)', () => {
    const previousTag = process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED;
    beforeEach(() => {
      jest.useFakeTimers().setSystemTime(new Date('2026-07-27T12:00:00.000Z'));
      process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED = 'true';
    });
    afterEach(() => {
      jest.useRealTimers();
      if (previousTag === undefined) {
        delete process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED;
      } else {
        process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED = previousTag;
      }
    });

    function socialEnvelope(input: {
      channelType: 'instagram' | 'facebook_messenger';
      stepKey: 'd0' | 'd3';
      lastInboundAt: string;
      assignedUserId?: string | null;
    }) {
      opportunitiesFindOne.mockResolvedValue({
        id: 'opportunity-1',
        status: 'open',
        autonomyMode: 'automatic',
        stageId: 'stage-1',
        inboxConversationId: 'conversation-1',
        rowVersion: 4,
        followMode: 'automatic',
        followMessage: 'Oi! Conseguiu ver a proposta?',
        assignedUserId:
          input.assignedUserId === undefined
            ? 'user-owner'
            : input.assignedUserId,
        metadata: {},
      });
      conversationsFindOne.mockResolvedValue({
        id: 'conversation-1',
        tenantId: 'tenant-1',
        workspaceId: 'workspace-1',
        opportunityId: 'opportunity-1',
        channelId: 'channel-ig',
        status: 'open',
        ownershipState: 'ai_active',
        ownershipVersion: 3,
        aiEnabled: true,
      });
      inboxChannelsFindOne.mockResolvedValue({
        id: 'channel-ig',
        type: input.channelType,
      });
      messagesFindOne.mockImplementation(
        (query: { where?: { direction?: string } }) =>
          Promise.resolve(
            query?.where?.direction === 'inbound'
              ? { id: 'inbound-1', occurredAt: new Date(input.lastInboundAt) }
              : null,
          ),
      );
      const envelope = deliveryEnvelope();
      envelope.payload.baselineAt = input.lastInboundAt;
      envelope.payload.templateRef = null;
      envelope.payload.text = 'Ainda tem interesse?';
      envelope.payload.automationRecipeKey = 'followup_idle_lead';
      envelope.payload.opportunityId = 'opportunity-1';
      envelope.payload.respectBusinessHours = false;
      envelope.payload.stepKey = input.stepKey;
      envelope.payload.followupSteps = [
        { stepKey: 'd0', enabled: true, delayMinutes: 180, channels: [] },
        {
          stepKey: 'd3',
          enabled: true,
          delayMinutes: 4320,
          channels: [{ channel: 'whatsapp', enabled: true }],
        },
        {
          stepKey: 'd7',
          enabled: true,
          delayMinutes: 10080,
          channels: [{ channel: 'whatsapp', enabled: true }],
        },
      ];
      return envelope;
    }

    it('sends D+0 automatically through the Instagram conversation', async () => {
      await consumer.handleTimer(
        socialEnvelope({
          channelType: 'instagram',
          stepKey: 'd0',
          lastInboundAt: '2026-07-27T09:00:00.000Z',
        }),
      );

      expect(send).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            channel: 'instagram_direct',
            connectionRef: 'channel-ig',
            text: 'Oi! Conseguiu ver a proposta?',
          }),
        }),
      );
    });

    it('records D+0 past the window without trying the channel', async () => {
      await consumer.handleTimer(
        socialEnvelope({
          channelType: 'facebook_messenger',
          stepKey: 'd0',
          lastInboundAt: '2026-07-25T09:00:00.000Z',
        }),
      );

      expect(send).not.toHaveBeenCalled();
      expect(outboxInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            channel: 'facebook_messenger',
            result: 'skipped_outside_messaging_window',
          }),
        }),
      );
    });

    it('turns D+3 into a pending manual step, reminds the owner and keeps the chain', async () => {
      await consumer.handleTimer(
        socialEnvelope({
          channelType: 'instagram',
          stepKey: 'd3',
          lastInboundAt: '2026-07-24T09:00:00.000Z',
        }),
      );

      // Never through the WhatsApp the step was configured with, never by the
      // platform at all: past 24h only a person may write.
      expect(send).not.toHaveBeenCalled();
      expect(opportunitiesUpdate).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'opportunity-1' }),
        expect.objectContaining({
          metadata: expect.objectContaining({
            followUp: expect.objectContaining({
              attempts: [
                expect.objectContaining({
                  stepKey: 'd3',
                  result: 'manual_pending',
                  channel: 'instagram_direct',
                  automationId: 'automation-1',
                  expiresAt: '2026-07-31T09:00:00.000Z',
                  proposedText: 'Ainda tem interesse?',
                }),
              ],
            }),
          }),
        }),
      );
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({
          alert: 'followup_manual_pending',
          opportunityId: 'opportunity-1',
          notifyOpportunityOwner: true,
          specificRecipientUserIds: [],
          idempotencyKey: 'followup.manual:timer-delivery:d3',
          followUp: { stepLabel: 'D+3', dueLabel: '31/07 06:00' },
        }),
      );
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ stepKey: 'd7' }),
        }),
      );
    });

    it('routes the reminder along the handoff route when the card has no owner', async () => {
      await consumer.handleTimer(
        socialEnvelope({
          channelType: 'facebook_messenger',
          stepKey: 'd3',
          lastInboundAt: '2026-07-24T09:00:00.000Z',
          assignedUserId: null,
        }),
      );

      expect(resolveHandoffRecipients).toHaveBeenCalled();
      expect(publish).toHaveBeenCalledWith(
        expect.objectContaining({ specificRecipientUserIds: ['user-route'] }),
      );
    });

    it('records the step as lost once even the 7-day human window closed', async () => {
      await consumer.handleTimer(
        socialEnvelope({
          channelType: 'instagram',
          stepKey: 'd3',
          lastInboundAt: '2026-07-19T09:00:00.000Z',
        }),
      );

      expect(publish).not.toHaveBeenCalled();
      expect(outboxInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            stepKey: 'd3',
            result: 'skipped_outside_human_window',
          }),
        }),
      );
    });

    it('offers no human window when the HUMAN_AGENT tag is switched off', async () => {
      process.env.INBOX_META_HUMAN_AGENT_TAG_ENABLED = 'false';

      await consumer.handleTimer(
        socialEnvelope({
          channelType: 'instagram',
          stepKey: 'd3',
          lastInboundAt: '2026-07-24T09:00:00.000Z',
        }),
      );

      expect(publish).not.toHaveBeenCalled();
      expect(outboxInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            result: 'skipped_outside_human_window',
          }),
        }),
      );
    });

    it('maps a channel window refusal to the window result', async () => {
      send.mockResolvedValue({
        status: 'refused',
        effectConfirmed: false,
        errorCode: 'message_outside_messaging_window',
      });

      await consumer.handleTimer(
        socialEnvelope({
          channelType: 'instagram',
          stepKey: 'd0',
          lastInboundAt: '2026-07-27T09:00:00.000Z',
        }),
      );

      expect(outboxInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            result: 'skipped_outside_messaging_window',
          }),
        }),
      );
    });
  });

  it('defers an attempt that comes due outside the quiet-hours envelope', async () => {
    // The old behaviour was to return here, which dropped this attempt *and*
    // the rest of the chain: the next one is only scheduled once this one runs.
    inboxSettingsFindOne.mockResolvedValue({
      businessHours: { enabled: true, timezone: 'UTC' },
    });
    const envelope = deliveryEnvelope();
    envelope.firedAt = '2026-07-27T04:00:00.000Z';
    envelope.payload.baselineAt = '2026-07-27T04:00:00.000Z';
    envelope.payload.attemptOffsetsHours = [0, 72, 168];

    await consumer.handleTimer(envelope);

    expect(send).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({
        fireAt: '2026-07-27T07:00:00.000Z',
        payload: envelope.payload,
      }),
    );
  });

  it('never lets an SMS attempt out at night, whatever the automation says (IX4)', async () => {
    inboxSettingsFindOne.mockResolvedValue({
      businessHours: { enabled: true, timezone: 'UTC' },
    });
    conversationsFindOne.mockResolvedValue({
      id: 'conversation-1',
      tenantId: 'tenant-1',
      workspaceId: 'workspace-1',
      agencyClientId: 'client-1',
      companyContextId: 'company-a',
      scopeKind: 'company',
      source: 'sms',
      status: 'open',
      ownershipState: 'ai_active',
      ownershipVersion: 3,
      aiEnabled: true,
    });
    const envelope = deliveryEnvelope();
    envelope.firedAt = '2026-07-27T04:00:00.000Z';
    envelope.payload.baselineAt = '2026-07-27T04:00:00.000Z';
    envelope.payload.attemptOffsetsHours = [0, 72, 168];
    envelope.payload.respectBusinessHours = false;

    await consumer.handleTimer(envelope);

    expect(send).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({ fireAt: '2026-07-27T07:00:00.000Z' }),
    );
  });

  it('stops a D+3 by SMS when the lead already answered on the SMS conversation it opened', async () => {
    linkedSmsReplied.mockResolvedValue(true);
    const envelope = deliveryEnvelope();
    envelope.payload.automationRecipeKey = 'followup_idle_lead';
    envelope.payload.stepKey = 'd3';
    envelope.payload.respectBusinessHours = false;
    envelope.payload.followupSteps = [
      {
        stepKey: 'd3',
        enabled: true,
        delayMinutes: 4320,
        channels: [
          { channel: 'sms', enabled: true, outsideWindowEnabled: true },
        ],
      },
    ];

    await consumer.handleTimer(envelope);

    expect(linkedSmsReplied).toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('sends when the attempt comes due inside the envelope', async () => {
    inboxSettingsFindOne.mockResolvedValue({
      businessHours: { enabled: true, timezone: 'UTC' },
    });
    await consumer.handleTimer(deliveryEnvelope());
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('reads the envelope in the automation zone, not the workspace one', async () => {
    // 23:00 in São Paulo is 02:00 UTC: the same instant is inside the envelope
    // for a workspace in UTC and well outside it for one in São Paulo.
    inboxSettingsFindOne.mockResolvedValue({
      businessHours: { enabled: true, timezone: 'UTC' },
    });
    const envelope = deliveryEnvelope();
    envelope.firedAt = '2026-07-28T02:00:00.000Z';
    envelope.payload.baselineAt = '2026-07-28T02:00:00.000Z';
    envelope.payload.attemptOffsetsHours = [0, 72, 168];
    envelope.payload.timezone = 'America/Sao_Paulo';

    await consumer.handleTimer(envelope);

    expect(send).not.toHaveBeenCalled();
    expect(schedule).toHaveBeenCalledWith(
      expect.objectContaining({ fireAt: '2026-07-28T10:00:00.000Z' }),
    );
  });

  describe('end of the cadence (§8A.5)', () => {
    const automation = (actionConfig: Record<string, unknown>) => ({
      id: 'automation-1',
      contextType: 'client',
      agencyClientId: 'client-1',
      companyContextId: 'company-a',
      recipeKey: 'followup_idle_lead',
      status: LeadFlowAutomationStatus.Active,
      publishedVersionId: 'version-1',
      actionConfig,
    });
    const sentAttempt = (at: string) => ({
      stepKey: 'd1',
      result: 'sent',
      channel: 'whatsapp',
      at,
      runId: 'run-1',
    });
    const card = (attempts: unknown[], overrides = {}) => ({
      id: 'opportunity-1',
      status: 'open',
      autonomyMode: 'automatic',
      followMode: 'automatic',
      rowVersion: 4,
      metadata: { followUp: { attempts } },
      ...overrides,
    });

    beforeEach(() => {
      automationsFindOne.mockResolvedValue(
        automation({ onExhausted: 'mark_lost', exhaustedGraceHours: 24 }),
      );
      opportunitiesFindOne.mockResolvedValue(
        card([sentAttempt('2026-07-27T12:00:00.000Z')]),
      );
      conversationsFind.mockResolvedValue([]);
      messagesFind.mockResolvedValue([]);
      markLost.mockResolvedValue({
        status: 'confirmed',
        effectConfirmed: true,
      });
    });

    const lastStep = () => {
      const envelope = deliveryEnvelope();
      envelope.payload.automationRecipeKey = 'followup_idle_lead';
      envelope.payload.opportunityId = 'opportunity-1';
      envelope.payload.stepKey = 'd1';
      envelope.payload.followupSteps = [
        { stepKey: 'd1', enabled: true, delayMinutes: 1320, channels: [] },
      ];
      return envelope;
    };

    it.each([
      [{ onExhausted: 'mark_lost', exhaustedGraceHours: 48 }, 1],
      [{ onExhausted: 'keep_open' }, 0],
      [{}, 0],
    ])(
      'after the last step with %j arms %i timer(s)',
      async (config, armed) => {
        automationsFindOne.mockResolvedValue(automation(config));
        const envelope = lastStep();

        await consumer.handleTimer(envelope);

        expect(schedule).toHaveBeenCalledTimes(armed);
        if (!armed) return;
        expect(schedule).toHaveBeenCalledWith(
          expect.objectContaining({
            fireAt: '2026-07-29T12:00:00.000Z',
            payload: expect.objectContaining({ kind: 'followup_exhaustion' }),
          }),
        );
      },
    );

    it('marks the silent lead lost and records it', async () => {
      await consumer.handleTimer(exhaustionEnvelope());

      expect(markLost).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ sentAttempts: 1, dryRun: false }),
          revalidation: expect.objectContaining({ expectedVersion: 4 }),
        }),
      );
      expect(outboxInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          eventName: 'leadflow.automations.followup.exhausted',
          payload: expect.objectContaining({ result: 'marked_lost' }),
        }),
      );
    });

    it('only records what it would do with the gate closed', async () => {
      gateEvaluate.mockResolvedValue({
        allowed: false,
        reason: 'action_not_allowed',
      });
      markLost.mockResolvedValue({
        status: 'confirmed',
        effectConfirmed: false,
      });

      await consumer.handleTimer(exhaustionEnvelope());

      expect(markLost).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({ dryRun: true }),
        }),
      );
      expect(outboxInsert).toHaveBeenCalledWith(
        expect.objectContaining({
          payload: expect.objectContaining({
            result: 'shadow',
            reason: 'action_not_allowed',
          }),
        }),
      );
    });

    it.each([
      ['the lead replied', () => messagesExist.mockResolvedValue(true)],
      [
        'someone else wrote since',
        () => messagesFind.mockResolvedValue([{ id: 'm', metadata: {} }]),
      ],
      [
        'no attempt reached the lead',
        () => opportunitiesFindOne.mockResolvedValue(card([])),
      ],
      [
        'the card follow-up is off',
        () =>
          opportunitiesFindOne.mockResolvedValue(
            card([sentAttempt('2026-07-27T12:00:00.000Z')], {
              followMode: 'disabled',
            }),
          ),
      ],
      [
        'the option was switched off',
        () =>
          automationsFindOne.mockResolvedValue(
            automation({ onExhausted: 'keep_open' }),
          ),
      ],
    ])('keeps the lead open when %s', async (_label, arrange) => {
      arrange();

      await consumer.handleTimer(exhaustionEnvelope());

      expect(markLost).not.toHaveBeenCalled();
    });

    it.each([
      ['2026-07-29T00:00:00.000Z', {}, '2026-07-30T00:00:00.000Z'],
      [
        '2026-07-27T12:00:00.000Z',
        { result: 'manual_pending', expiresAt: '2026-08-02T12:00:00.000Z' },
        '2026-08-02T12:00:00.000Z',
      ],
    ])('waits when the last attempt is %s %j', async (at, extra, fireAt) => {
      opportunitiesFindOne.mockResolvedValue(
        card([{ ...sentAttempt(at), ...extra }]),
      );

      await consumer.handleTimer(exhaustionEnvelope());

      expect(markLost).not.toHaveBeenCalled();
      expect(schedule).toHaveBeenCalledWith(
        expect.objectContaining({ fireAt }),
      );
    });
  });
});

function idleEnvelope() {
  return {
    timerId: 'timer-idle',
    timerKey: 'idle',
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    purpose: 'automation_followup',
    consumerKey: 'leadflow.automations.followup',
    scheduledAt: '2026-07-26T12:00:00.000Z',
    firedAt: '2026-07-27T12:00:00.000Z',
    attempt: 1,
    payload: {
      kind: 'idle_detection',
      automationId: 'automation-1',
      conversationId: 'conversation-1',
      baselineMessageId: 'message-1',
      baselineAt: '2026-07-26T12:00:00.000Z',
      idleHours: 24,
    },
  } as never;
}

function exhaustionEnvelope(): TimerFireEnvelope & {
  payload: Record<string, unknown>;
} {
  return {
    ...deliveryEnvelope(),
    timerId: 'timer-exhausted',
    timerKey: 'followup:automation-1:opportunity-1:exhausted',
    firedAt: '2026-07-29T12:00:00.000Z',
    payload: {
      kind: 'followup_exhaustion',
      automationId: 'automation-1',
      conversationId: 'conversation-1',
      opportunityId: 'opportunity-1',
      baselineAt: '2026-07-26T12:00:00.000Z',
    },
  };
}

function deliveryEnvelope(): TimerFireEnvelope & {
  payload: Record<string, unknown>;
} {
  return {
    timerId: 'timer-delivery',
    timerKey: 'delivery',
    tenantId: 'tenant-1',
    workspaceId: 'workspace-1',
    purpose: 'automation_followup',
    consumerKey: 'leadflow.automations.followup',
    scheduledAt: '2026-07-26T12:00:00.000Z',
    firedAt: '2026-07-27T12:00:00.000Z',
    attempt: 1,
    payload: {
      kind: 'followup_delivery',
      automationId: 'automation-1',
      conversationId: 'conversation-1',
      baselineAt: '2026-07-26T12:00:00.000Z',
      attemptIndex: 0,
      attemptOffsetsHours: [24, 72, 168],
      stopIfReplied: true,
      stopIfHandoff: true,
      respectBusinessHours: true,
      text: 'Podemos continuar?',
      templateRef: 'followup_v1',
    },
  };
}
