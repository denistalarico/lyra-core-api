import {
  interpretQuestion,
  parseClassification,
  type OrionAssistantIntent,
  analysisPeriodOf,
  analysisTopicOf,
} from './orion-assistant.intents';

describe('interpretQuestion (layer 1, no AI)', () => {
  it.each<[string, OrionAssistantIntent]>([
    ['oi', 'greeting'],
    ['Bom dia, Orion!', 'greeting'],
    ['o que você sabe fazer?', 'help'],
    ['quanto eu devo?', 'invoices'],
    ['Quando vence a fatura?', 'invoices'],
    ['me manda o pix', 'invoices'],
    ['como pagar o boleto', 'invoices'],
    ['qual o prazo da fatura', 'invoices'],
    ['quando vence o contrato?', 'contract'],
    ['o que tenho para aprovar?', 'approvals'],
    ['aprovações pendentes', 'approvals'],
    ['meus prazos', 'tasks'],
    ['tem tarefa atrasada?', 'tasks'],
    ['conversas de hoje', 'conversations'],
    ['quantas mensagens chegaram ontem', 'conversations'],
    ['qual o tempo de resposta hoje?', 'response_time'],
    ['quantas transferências para humano?', 'handoffs'],
    ['como está o funil?', 'opportunities'],
    ['leads do instagram esta semana', 'opportunities'],
    ['meus compromissos', 'appointments'],
    ['como está a agenda de hoje', 'appointments'],
    ['você está ativo?', 'agent_status'],
    ['quantos seguidores ganhei', 'social'],
    ['como estão as redes sociais', 'social'],
    ['por que as vendas caíram?', 'analysis'],
    ['@Orion, pausa o agente até amanhã', 'action'],
    ['cria uma tarefa para o João', 'action'],
    ['pode cancelar o compromisso das 15h?', 'action'],
    ['paga a fatura', 'action'],
    ['xyz blá', 'unknown'],
  ])('%s → %s', (text, intent) => {
    expect(interpretQuestion(text).intent).toBe(intent);
  });

  it.each<[string, OrionAssistantIntent]>([
    ['por que o WhatsApp desconectou?', 'support'],
    ['o WhatsApp caiu, e agora?', 'support'],
    ['por que o agente não respondeu a mensagem?', 'support'],
    ['por que a campanha não foi publicada?', 'support'],
    ['por que a publicação deu errado?', 'support'],
    ['por que o lead não apareceu no CRM?', 'support'],
    ['por que não consigo conectar o Instagram?', 'support'],
    ['o que fazer quando dá erro ao salvar?', 'support'],
    ['por que a notificação não chegou?', 'support'],
    ['por que a agenda não funciona?', 'support'],
    ['por que a campanha deu errado?', 'analysis'],
    ['por que a campanha não funcionou?', 'analysis'],
    ['por que a campanha não gerou leads?', 'analysis'],
    ['por que os leads sumiram?', 'analysis'],
    ['por que o Instagram caiu?', 'analysis'],
    ['por que não estamos respondendo rápido?', 'analysis'],
    ['por que não aparecemos no Google?', 'analysis'],
    ['analise os erros do atendimento', 'analysis'],
    ['conversas com erro hoje', 'conversations'],
  ])('support or business: %s → %s', (text, intent) => {
    expect(interpretQuestion(text).intent).toBe(intent);
  });

  it('reads the period, today by default', () => {
    expect(interpretQuestion('conversas').period).toBe('today');
    expect(interpretQuestion('conversas de ontem').period).toBe('yesterday');
    expect(interpretQuestion('vendas da semana').period).toBe('last_7_days');
    expect(interpretQuestion('vendas do mês passado').period).toBe(
      'last_month',
    );
    expect(interpretQuestion('vendas este mês').period).toBe('this_month');
  });
});

describe('parseClassification (layer 2)', () => {
  it('keeps only the two enums', () => {
    expect(
      parseClassification(
        '{"intent":"invoices","period":"this_month","userId":"x","allow":true}',
      ),
    ).toEqual({ intent: 'invoices', period: 'this_month' });
    for (const content of [
      'fatura',
      '{"intent":"drop_tables","period":"forever"}',
      'null',
    ])
      expect(parseClassification(content)).toEqual({
        intent: 'unknown',
        period: 'today',
      });
  });
});

describe('analysis subject and period (F8)', () => {
  it.each([
    ['como melhorar o atendimento?', 'service'],
    ['analise as conversas do instagram', 'service'],
    ['por que as vendas caíram?', 'sales'],
    ['compare a conversão do funil', 'sales'],
    ['como aumentar seguidores?', 'social'],
    ['o que melhorar?', null],
  ])('%s', (text, topic) => {
    expect(analysisTopicOf(text)).toBe(topic);
  });

  it('looks at 30 days unless the period was said', () => {
    expect(analysisPeriodOf('analise as vendas', 'sales', 'today')).toBe(
      'last_30_days',
    );
    expect(analysisPeriodOf('analise as vendas hoje', 'sales', 'today')).toBe(
      'today',
    );
    expect(
      analysisPeriodOf('analise as vendas de ontem', 'sales', 'yesterday'),
    ).toBe('yesterday');
    expect(analysisPeriodOf('analise o social hoje', 'social', 'today')).toBe(
      'last_30_days',
    );
  });
});
