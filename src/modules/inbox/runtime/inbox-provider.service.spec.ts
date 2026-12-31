import { AiSpendDeniedError } from '../../ai-costs/ai-spend-gate.service';
import { InboxProviderService } from './inbox-provider.service';
import {
  TEST_AI_SUBJECT,
  fakeAiUsage,
} from '../../ai-costs/testing/ai-usage.fake';

const config = {
  transcriptionMode: 'mock',
  decisionMode: 'mock',
  multimodalEnabled: true,
  transcriptionProcessorVersion: 'test-v1',
  maxImagesPerRun: 3,
};
const budget = {
  reserve: jest.fn().mockResolvedValue({
    id: 'reservation',
    operation: 'transcription',
    reservedCostUsd: 0.02,
  }),
  succeed: jest.fn().mockResolvedValue(0.001),
  fail: jest.fn().mockResolvedValue(undefined),
};

describe('InboxProviderService', () => {
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });
  it('transcribes valid synthetic audio without touching the original asset', async () => {
    const provider = new InboxProviderService(
      config as never,
      budget as never,
      fakeAiUsage(),
    );
    const result = await provider.transcribe({
      usage: TEST_AI_SUBJECT,
      tenantId: 't',
      workspaceId: 'w',
      assetId: 'a',
      mimeType: 'audio/ogg',
      byteSize: 4,
      checksum: 'sum',
      bytes: Buffer.from('OggS'),
      correlationId: 'c',
      idempotencyKey: 'i',
    });
    expect(result).toMatchObject({
      outcome: 'content',
      provider: 'mock',
      processorVersion: 'test-v1',
    });
  });

  it('represents inaudible audio as an empty result instead of invented text', async () => {
    const provider = new InboxProviderService(
      config as never,
      budget as never,
      fakeAiUsage(),
    );
    const result = await provider.transcribe({
      usage: TEST_AI_SUBJECT,
      tenantId: 't',
      workspaceId: 'w',
      assetId: 'a',
      mimeType: 'audio/ogg',
      byteSize: 9,
      checksum: 'sum',
      bytes: Buffer.from('INAUDIBLE'),
      correlationId: 'c',
      idempotencyKey: 'i',
    });
    expect(result).toMatchObject({ outcome: 'empty', text: '' });
  });

  it('uses images in the same multimodal decision run in mock mode', async () => {
    const provider = new InboxProviderService(
      config as never,
      budget as never,
      fakeAiUsage(),
    );
    const result = await provider.decide({
      usage: { ...TEST_AI_SUBJECT, feature: 'leadflow.agent_decision' },
      tenantId: 't',
      workspaceId: 'w',
      correlationId: 'c',
      idempotencyKey: 'i',
      agent: { id: null, versionId: null, snapshot: {} },
      businessMode: 'general',
      workspaceConfig: {},
      contact: { id: null },
      opportunity: null,
      ownership: { state: 'ai_active', version: 1 },
      allowedActions: [],
      allowedEvidenceRefs: ['message:message', 'image:image'],
      systemPolicy: 'policy',
      untrustedData: 'data',
      promptVersion: 'v1',
      promptHash: 'hash',
      images: [
        {
          assetId: 'image',
          evidenceRef: 'image:image',
          mimeType: 'image/png',
          bytes: Buffer.from('png'),
        },
      ],
      repairAttempt: false,
    });
    expect(result.usage.images).toBe(1);
    expect(result.decision).toMatchObject({ schema_version: 1 });
  });

  it('runs the separate vision processor only when fallback is explicit', async () => {
    const disabled = new InboxProviderService(
      {
        ...config,
        multimodalEnabled: false,
        visionFallbackEnabled: false,
      } as never,
      budget as never,
      fakeAiUsage(),
    );
    expect(disabled.supportsMultimodal()).toBe(false);
    await expect(
      disabled.analyzeImage({
        usage: TEST_AI_SUBJECT,
        tenantId: 't',
        workspaceId: 'w',
        assetId: 'a',
        mimeType: 'image/png',
        checksum: 'sum',
        bytes: Buffer.from('png'),
        idempotencyKey: 'i',
      }),
    ).rejects.toMatchObject({ code: 'vision_fallback_disabled' });
    const enabled = new InboxProviderService(
      {
        ...config,
        multimodalEnabled: false,
        visionFallbackEnabled: true,
        visionProcessorVersion: 'vision-test-v1',
      } as never,
      budget as never,
      fakeAiUsage(),
    );
    await expect(
      enabled.analyzeImage({
        usage: TEST_AI_SUBJECT,
        tenantId: 't',
        workspaceId: 'w',
        assetId: 'a',
        mimeType: 'image/png',
        checksum: 'sum',
        bytes: Buffer.from('png'),
        idempotencyKey: 'i',
      }),
    ).resolves.toMatchObject({
      provider: 'mock',
      processorVersion: 'vision-test-v1',
    });
  });

  it('bounds retryable live-provider failures to the configured attempt count', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 503 }));
    const provider = new InboxProviderService(
      {
        ...config,
        transcriptionMode: 'live',
        transcriptionModel: 'transcription-test',
        endpoint: 'https://provider.invalid/v1',
        apiKey: 'test-only',
        maxAttempts: 2,
        timeoutMs: 1_000,
      } as never,
      budget as never,
      fakeAiUsage(),
    );
    await expect(
      provider.transcribe({
        usage: TEST_AI_SUBJECT,
        tenantId: 't',
        workspaceId: 'w',
        assetId: 'a',
        mimeType: 'audio/ogg',
        byteSize: 4,
        checksum: 'sum',
        bytes: Buffer.from('OggS'),
        correlationId: 'c',
        idempotencyKey: 'i',
      }),
    ).rejects.toMatchObject({ code: 'provider_unavailable', retryable: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('categorizes rate limiting as retryable without exceeding the attempt cap', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValue(new Response('{}', { status: 429 }));
    const provider = liveTranscriptionProvider({ maxAttempts: 1 });
    await expect(
      provider.transcribe(transcriptionInput()),
    ).rejects.toMatchObject({
      code: 'provider_rate_limited',
      retryable: true,
      attempts: 1,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('uses the JSON response format supported by GPT-4o transcription models', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        text: 'Mensagem sintética para o teste supervisionado.',
        language: 'pt',
        duration: 2.5,
      }),
    );
    const provider = liveTranscriptionProvider();

    await expect(
      provider.transcribe({
        ...transcriptionInput(),
        mimeType: 'audio/wav',
        bytes: Buffer.from('RIFF'),
      }),
    ).resolves.toMatchObject({
      outcome: 'content',
      text: 'Mensagem sintética para o teste supervisionado.',
      model: 'gpt-4o-mini-transcribe',
    });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.body).toBeInstanceOf(FormData);
    expect((init.body as FormData).get('response_format')).toBe('json');
    expect(
      ((init.body as FormData).get('file') as unknown as { name: string }).name,
    ).toBe('a.wav');
  });

  it('speaks the gpt-transcribe contract: languages list, detected code, billed seconds', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        text: 'Could you send me the price list?',
        languages: [{ code: 'en' }],
        usage: {
          type: 'tokens',
          input_tokens: 14,
          output_tokens: 45,
          total_tokens: 59,
        },
      }),
    );
    const provider = liveTranscriptionProvider({
      transcriptionModel: 'gpt-transcribe',
    });

    const result = await provider.transcribe({
      ...transcriptionInput(),
      expectedLanguage: 'pt-BR',
      mimeType: 'audio/wav',
      bytes: Buffer.from('RIFF'),
    });

    const form = (fetchMock.mock.calls[0][1] as RequestInit).body as FormData;
    expect(form.getAll('languages[]')).toEqual(['pt']);
    expect(form.has('language')).toBe(false);
    expect(form.get('response_format')).toBe('json');
    expect(result.language).toBe('en');
    // Unreadable bytes: no duration is invented.
    expect(result.usage).toMatchObject({
      audioSeconds: undefined,
      inputTokens: 14,
      outputTokens: 45,
    });
  });

  it('prefers the billed duration the provider reports', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        text: 'Olá',
        usage: { type: 'duration', seconds: 12 },
      }),
    );
    const result = await liveTranscriptionProvider({
      transcriptionModel: 'gpt-transcribe',
    }).transcribe(transcriptionInput());
    expect(result.usage.audioSeconds).toBe(12);
    expect(result.language).toBeNull();
  });

  it('reads a PDF as a file input on the decision model and flags an unreadable one', async () => {
    const fetchMock = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            {
              message: { content: ' OD -1,25  OE -1,00 ' },
              finish_reason: 'stop',
            },
          ],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          choices: [
            { message: { content: 'ILEGIVEL' }, finish_reason: 'stop' },
          ],
        }),
      );
    const provider = liveDecisionProvider();
    const input = {
      tenantId: 't',
      workspaceId: 'w',
      assetId: 'a',
      mimeType: 'application/pdf',
      checksum: 'sum',
      bytes: Buffer.from('%PDF-1.7'),
      idempotencyKey: 'i',
    };

    await expect(
      provider.readDocument({ ...input, usage: TEST_AI_SUBJECT }),
    ).resolves.toMatchObject({
      text: 'OD -1,25  OE -1,00',
      readable: true,
      model: 'gpt-5.6-terra',
      processorVersion: 'document-v1',
    });
    const body = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    ) as {
      model: string;
      messages: Array<{ content: unknown }>;
    };
    expect(body.model).toBe('gpt-5.6-terra');
    expect(body.messages[1].content).toEqual([
      {
        type: 'file',
        file: {
          filename: 'a.pdf',
          file_data: `data:application/pdf;base64,${Buffer.from('%PDF-1.7').toString('base64')}`,
        },
      },
    ]);
    expect(budget.reserve).toHaveBeenCalledWith(
      expect.objectContaining({ operation: 'vision' }),
    );

    await expect(
      provider.readDocument({ ...input, usage: TEST_AI_SUBJECT }),
    ).resolves.toMatchObject({
      text: '',
      readable: false,
    });
  });

  it('preserves verbose JSON for Whisper transcription compatibility', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        text: 'Mensagem via Whisper.',
        language: 'pt',
        duration: 1.5,
      }),
    );
    const provider = liveTranscriptionProvider({
      transcriptionModel: 'whisper-1',
    });

    await expect(
      provider.transcribe(transcriptionInput()),
    ).resolves.toMatchObject({
      text: 'Mensagem via Whisper.',
      language: 'pt',
      usage: { audioSeconds: 1.5 },
    });

    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect((init.body as FormData).get('response_format')).toBe('verbose_json');
  });

  it('categorizes a provider timeout as retryable and persists the failure', async () => {
    jest
      .spyOn(global, 'fetch')
      .mockRejectedValue(new DOMException('timed out', 'TimeoutError'));
    const provider = liveTranscriptionProvider({ maxAttempts: 1 });
    await expect(
      provider.transcribe(transcriptionInput()),
    ).rejects.toMatchObject({
      code: 'provider_timeout',
      retryable: true,
      attempts: 1,
    });
    expect(budget.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ errorCode: 'provider_timeout', attempts: 1 }),
    );
  });

  it.each([
    ['gpt-5.6-terra', { reasoning_effort: 'none' }, 'temperature'],
    ['gpt-5.6-luna', { reasoning_effort: 'none' }, 'temperature'],
    ['gpt-6.1-terra', { reasoning_effort: 'none' }, 'temperature'],
    ['gpt-6-luna', { reasoning_effort: 'none' }, 'temperature'],
    ['gpt-6.2-sol', { reasoning_effort: 'low' }, 'temperature'],
    ['gpt-6.1-sol', { reasoning_effort: 'low' }, 'temperature'],
    ['gpt-6.2-astra', { reasoning_effort: 'low' }, 'temperature'],
    ['gpt-4o', { temperature: 0 }, 'reasoning_effort'],
  ] as const)(
    'serializes strict Chat Completions Structured Outputs for %s without leaking the key into the body',
    async (model, generationControls, absentControl) => {
      const fetchMock = jest.spyOn(global, 'fetch').mockResolvedValue(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(validDecision()) },
            },
          ],
          usage: {
            prompt_tokens: 100,
            prompt_tokens_details: { cached_tokens: 20 },
            completion_tokens: 50,
            total_tokens: 150,
          },
        }),
      );
      const provider = new InboxProviderService(
        {
          ...config,
          decisionMode: 'live',
          decisionModel: model,
          endpoint: 'https://provider.invalid/v1',
          apiKey: 'test-secret-never-in-body',
          maxAttempts: 1,
          timeoutMs: 1_000,
          imageDetail: 'low',
        } as never,
        budget as never,
        fakeAiUsage(),
      );
      const result = await provider.decide(decisionInput());
      const init = fetchMock.mock.calls[0][1] as RequestInit;
      expect(init.redirect).toBe('error');
      if (typeof init.body !== 'string') throw new Error('body_missing');
      const serialized = init.body;
      const body = JSON.parse(serialized) as Record<string, unknown>;
      const schema = (
        body.response_format as {
          json_schema: { schema: Record<string, unknown> };
        }
      ).json_schema.schema;
      const actionItems = (
        schema.properties as {
          proposed_actions: { items: Record<string, unknown> };
        }
      ).proposed_actions.items;
      expect(serialized).not.toContain('test-secret-never-in-body');
      expect(body).toMatchObject({ model, ...generationControls });
      expect(body).not.toHaveProperty(absentControl);
      expect(schema).toMatchObject({ additionalProperties: false });
      expect(actionItems).toMatchObject({
        additionalProperties: false,
        required: ['type', 'value'],
      });
      const evidenceItems = (
        schema.properties as {
          evidence_refs: { items: Record<string, unknown> };
        }
      ).evidence_refs.items;
      expect(evidenceItems).toEqual({
        type: 'string',
        enum: ['image:image', 'message:message'],
      });
      expect(result.usage).toMatchObject({ cachedInputTokens: 20, images: 1 });
    },
  );

  it('asks for the disposition as a closed list the model cannot extend', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(validDecision()) },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      ),
    );
    await liveDecisionProvider().decide(decisionInput());
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const schema = (
      JSON.parse(init.body as string) as {
        response_format: {
          json_schema: {
            schema: {
              required: string[];
              properties: { disposition: { enum: string[] } };
            };
          };
        };
      }
    ).response_format.json_schema.schema;
    expect(schema.required).toContain('disposition');
    expect(schema.properties.disposition.enum).toEqual([
      'continue',
      'acknowledgement',
      'done_success',
      'declined',
      'out_of_scope_topic',
    ]);
  });

  it('closes handoff_route_id on the routes the agent registered', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(validDecision()) },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      ),
    );
    const schemaOf = (call: number) =>
      (
        JSON.parse(
          (fetchMock.mock.calls[call][1] as RequestInit).body as string,
        ) as {
          response_format: {
            json_schema: {
              schema: {
                required: string[];
                properties: { handoff_route_id: unknown };
              };
            };
          };
        }
      ).response_format.json_schema.schema;

    await liveDecisionProvider().decide({
      ...decisionInput(),
      handoffRouteIds: ['vendas', 'reclamacoes', 'vendas'],
    });
    await liveDecisionProvider().decide(decisionInput());

    expect(schemaOf(0).required).toContain('handoff_route_id');
    expect(schemaOf(0).properties.handoff_route_id).toEqual({
      anyOf: [
        { type: 'null' },
        { type: 'string', enum: ['reclamacoes', 'vendas'] },
      ],
    });
    // Without routes the field exists but can only be null.
    expect(schemaOf(1).required).toContain('handoff_route_id');
    expect(schemaOf(1).properties.handoff_route_id).toEqual({ type: 'null' });
  });

  it('opens schedule_appointment only where the agent books (AG7)', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(validDecision()) },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      ),
    );
    const schemaOf = (call: number) =>
      (
        JSON.parse(
          (fetchMock.mock.calls[call][1] as RequestInit).body as string,
        ) as {
          response_format: {
            json_schema: {
              schema: {
                required: string[];
                properties: { schedule_appointment: unknown };
              };
            };
          };
        }
      ).response_format.json_schema.schema;

    await liveDecisionProvider().decide({
      ...decisionInput(),
      appointmentSchedule: true,
    });
    await liveDecisionProvider().decide(decisionInput());

    expect(schemaOf(0).required).toContain('schedule_appointment');
    expect(schemaOf(0).properties.schedule_appointment).toEqual({
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['slot_id', 'subject'],
          properties: {
            slot_id: { type: 'string' },
            subject: { type: ['string', 'null'] },
          },
        },
      ],
    });
    expect(schemaOf(1).required).toContain('schedule_appointment');
    expect(schemaOf(1).properties.schedule_appointment).toEqual({
      type: 'null',
    });
  });

  it('opens appointment_request only where the role and the flow allow it (AG6)', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(validDecision()) },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      ),
    );
    const schemaOf = (call: number) =>
      (
        JSON.parse(
          (fetchMock.mock.calls[call][1] as RequestInit).body as string,
        ) as {
          response_format: {
            json_schema: {
              schema: {
                required: string[];
                properties: { appointment_request: unknown };
              };
            };
          };
        }
      ).response_format.json_schema.schema;

    await liveDecisionProvider().decide({
      ...decisionInput(),
      appointmentRequest: true,
    });
    await liveDecisionProvider().decide(decisionInput());

    expect(schemaOf(0).required).toContain('appointment_request');
    expect(schemaOf(0).properties.appointment_request).toEqual({
      anyOf: [
        { type: 'null' },
        {
          type: 'object',
          additionalProperties: false,
          required: ['preference', 'subject'],
          properties: {
            preference: { type: ['string', 'null'] },
            subject: { type: ['string', 'null'] },
          },
        },
      ],
    });
    // Closed by default: the field exists but can only be null.
    expect(schemaOf(1).required).toContain('appointment_request');
    expect(schemaOf(1).properties.appointment_request).toEqual({
      type: 'null',
    });
  });

  it('opens support only for a Support agent, as a closed turn and subject (AG9)', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(validDecision()) },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      ),
    );
    const schemaOf = (call: number) =>
      (
        JSON.parse(
          (fetchMock.mock.calls[call][1] as RequestInit).body as string,
        ) as {
          response_format: {
            json_schema: {
              schema: { required: string[]; properties: { support: unknown } };
            };
          };
        }
      ).response_format.json_schema.schema;

    await liveDecisionProvider().decide({
      ...decisionInput(),
      supportSignals: true,
    });
    await liveDecisionProvider().decide(decisionInput());

    expect(schemaOf(0).required).toContain('support');
    expect(schemaOf(0).properties.support).toEqual({
      type: 'object',
      additionalProperties: false,
      required: ['turn', 'sensitive_topic'],
      properties: {
        turn: { enum: ['solution', 'clarification', 'no_basis', 'none'] },
        sensitive_topic: {
          anyOf: [
            { type: 'null' },
            {
              type: 'string',
              enum: ['billing', 'refund', 'cancellation', 'legal'],
            },
          ],
        },
      },
    });
    // Closed by default: the field exists but can only be null.
    expect(schemaOf(1).required).toContain('support');
    expect(schemaOf(1).properties.support).toEqual({ type: 'null' });
  });

  it('asks for the subject of the request as a closed list', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(validDecision()) },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      ),
    );
    await liveDecisionProvider().decide(decisionInput());
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    const schema = (
      JSON.parse(init.body as string) as {
        response_format: {
          json_schema: {
            schema: {
              required: string[];
              properties: { intent: { enum: string[] } };
            };
          };
        };
      }
    ).response_format.json_schema.schema;
    expect(schema.required).toContain('intent');
    expect(schema.properties.intent.enum).toEqual([
      'sales_interest',
      'support_request',
      'order_or_reservation_status',
      'information',
      'other',
    ]);
  });

  it('closes the flow field to the ids of the agent flow, and to null without one', async () => {
    const fetchMock = jest.spyOn(global, 'fetch').mockImplementation(() =>
      Promise.resolve(
        Response.json({
          choices: [
            {
              finish_reason: 'stop',
              message: { content: JSON.stringify(validDecision()) },
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
      ),
    );
    const provider = liveDecisionProvider();
    const flowSchemaOf = (callIndex: number) => {
      const init = fetchMock.mock.calls[callIndex][1] as RequestInit;
      const body = JSON.parse(init.body as string) as {
        response_format: {
          json_schema: {
            schema: {
              required: string[];
              properties: { flow: Record<string, unknown> };
            };
          };
        };
      };
      const schema = body.response_format.json_schema.schema;
      expect(schema.required).toContain('flow');
      return schema.properties.flow;
    };
    await provider.decide({
      ...decisionInput(),
      flow: { nodeIds: ['b', 'a', 'a'], branchIds: ['x'] },
    });
    expect(flowSchemaOf(0)).toMatchObject({
      anyOf: [
        { type: 'null' },
        {
          additionalProperties: false,
          required: ['node_id', 'transition', 'branch_id'],
          properties: {
            node_id: { enum: ['a', 'b'] },
            branch_id: { anyOf: [{ type: 'null' }, { enum: ['x'] }] },
          },
        },
      ],
    });
    await provider.decide(decisionInput());
    expect(flowSchemaOf(1)).toEqual({ type: 'null' });
  });

  it('categorizes a Structured Outputs refusal without attempting schema repair', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        choices: [
          {
            finish_reason: 'stop',
            message: { refusal: 'refused' },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    );
    const provider = new InboxProviderService(
      {
        ...config,
        decisionMode: 'live',
        decisionModel: 'gpt-5.6-terra',
        endpoint: 'https://provider.invalid/v1',
        apiKey: 'test-only',
        maxAttempts: 1,
        timeoutMs: 1_000,
        imageDetail: 'low',
      } as never,
      budget as never,
      fakeAiUsage(),
    );
    await expect(provider.decide(decisionInput())).rejects.toMatchObject({
      code: 'provider_refusal',
      retryable: false,
      attempts: 1,
    });
    expect(budget.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ refused: true, errorCode: 'provider_refusal' }),
    );
  });

  it('categorizes a content-filter finish as a non-retryable safety rejection', async () => {
    jest.spyOn(global, 'fetch').mockResolvedValue(
      Response.json({
        choices: [
          {
            finish_reason: 'content_filter',
            message: { content: '' },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 0, total_tokens: 10 },
      }),
    );
    const provider = liveDecisionProvider();
    await expect(provider.decide(decisionInput())).rejects.toMatchObject({
      code: 'provider_safety_rejected',
      retryable: false,
      attempts: 1,
    });
    expect(budget.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        refused: true,
        errorCode: 'provider_safety_rejected',
      }),
    );
  });

  it('blocks a live call before fetch when the durable budget is exhausted', async () => {
    const fetchMock = jest.spyOn(global, 'fetch');
    const exhaustedBudget = {
      ...budget,
      reserve: jest.fn().mockRejectedValue(
        Object.assign(new Error('provider_budget_exhausted'), {
          code: 'provider_budget_exhausted',
          retryable: false,
        }),
      ),
    };
    const provider = new InboxProviderService(
      {
        ...config,
        decisionMode: 'live',
        decisionModel: 'gpt-5.6-terra',
        endpoint: 'https://provider.invalid/v1',
        apiKey: 'test-only',
        maxAttempts: 1,
        timeoutMs: 1_000,
        imageDetail: 'low',
      } as never,
      exhaustedBudget as never,
      fakeAiUsage(),
    );
    await expect(provider.decide(decisionInput())).rejects.toMatchObject({
      code: 'provider_budget_exhausted',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
  it('turns a spend refusal into an exhausted budget, holding nothing (AI-ECO-E2)', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const usage = fakeAiUsage();
    usage.gate.reserve.mockRejectedValue(
      new AiSpendDeniedError('tenant_budget_exhausted'),
    );
    const provider = new InboxProviderService(
      {
        ...config,
        transcriptionMode: 'live',
        transcriptionModel: 'gpt-transcribe',
        endpoint: 'https://api.openai.com/v1',
        apiKey: 'test',
        timeoutMs: 1000,
        maxAttempts: 2,
      } as never,
      budget as never,
      usage,
    );
    await expect(
      provider.transcribe({
        usage: TEST_AI_SUBJECT,
        tenantId: 't',
        workspaceId: 'w',
        assetId: 'a',
        mimeType: 'audio/ogg',
        byteSize: 4,
        checksum: 'sum',
        bytes: Buffer.from('OggS'),
        correlationId: 'c',
        idempotencyKey: 'i',
      }),
    ).rejects.toMatchObject({
      code: 'provider_budget_exhausted',
      retryable: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(usage.entries).toEqual([]);
    expect(budget.fail).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        errorCode: 'ai_spend_tenant_budget_exhausted',
        unsent: true,
      }),
    );
  });
});

function decisionInput() {
  return {
    usage: {
      ...TEST_AI_SUBJECT,
      feature: 'leadflow.agent_decision' as const,
    },
    tenantId: 't',
    workspaceId: 'w',
    correlationId: 'c',
    idempotencyKey: 'decision-i',
    agent: { id: null, versionId: null, snapshot: {} },
    businessMode: 'general',
    workspaceConfig: {},
    contact: { id: null },
    opportunity: null,
    ownership: { state: 'ai_active', version: 1 },
    allowedActions: [],
    allowedEvidenceRefs: ['message:message', 'image:image'],
    systemPolicy: 'policy',
    untrustedData: 'data',
    promptVersion: 'v1',
    promptHash: 'hash',
    images: [
      {
        assetId: 'image',
        evidenceRef: 'image:image',
        mimeType: 'image/png',
        bytes: Buffer.from('png'),
      },
    ],
    repairAttempt: false,
  };
}

function transcriptionInput() {
  return {
    usage: TEST_AI_SUBJECT,
    tenantId: 't',
    workspaceId: 'w',
    assetId: 'a',
    mimeType: 'audio/ogg',
    byteSize: 4,
    checksum: 'sum',
    bytes: Buffer.from('OggS'),
    correlationId: 'c',
    idempotencyKey: 'transcription-i',
  };
}

function liveTranscriptionProvider(overrides: Record<string, unknown> = {}) {
  return new InboxProviderService(
    {
      ...config,
      transcriptionMode: 'live',
      transcriptionModel: 'gpt-4o-mini-transcribe',
      endpoint: 'https://provider.invalid/v1',
      apiKey: 'test-only',
      maxAttempts: 1,
      timeoutMs: 1_000,
      ...overrides,
    } as never,
    budget as never,
    fakeAiUsage(),
  );
}

function liveDecisionProvider() {
  return new InboxProviderService(
    {
      ...config,
      decisionMode: 'live',
      decisionModel: 'gpt-5.6-terra',
      endpoint: 'https://provider.invalid/v1',
      apiKey: 'test-only',
      maxAttempts: 1,
      timeoutMs: 1_000,
      imageDetail: 'low',
    } as never,
    budget as never,
    fakeAiUsage(),
  );
}

function validDecision() {
  return {
    schema_version: 1,
    reply: 'Resposta supervisionada',
    follow_text: null,
    follow_text_next_day: null,
    stage_key: null,
    stage_name: null,
    tags: [],
    handoff: false,
    handoff_reason: null,
    agent_summary: 'Resumo',
    service: null,
    urgency: 'normal',
    close_reason: null,
    confidence: 0.9,
    evidence_refs: ['image:image'],
    extracted_facts: [],
    recommended_cta: null,
    proposed_phase: null,
    stage_transition: null,
    proposed_actions: [],
  };
}
