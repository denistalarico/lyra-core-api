import { OrionActionService } from './orion-action.service';
import { NOT_MY_AREA_TEXT } from './orion-assistant.answers';
import {
  forbiddenText,
  missingArgs,
  parseAction,
  readModelAction,
} from './orion-actions';
import {
  interpretQuestion,
  parseClassification,
} from './orion-assistant.intents';

/** Tuesday, 29/12/2026, 10h in São Paulo. */
const now = new Date('2026-12-29T13:00:00.000Z');
const parse = (text: string) =>
  parseAction(text, { now, timeZone: 'America/Sao_Paulo' });

/**
 * F9 — what the rules understand without AI (D23). Every phrase here is one a
 * person would type; add the ones that fail in real use.
 */
describe('parseAction: the Portuguese phrases', () => {
  it.each<[string, string, Record<string, unknown>]>([
    ['pause o agente Bia', 'pause_agent', { agent: 'Bia' }],
    ['pausa a Bia', 'pause_agent', { agent: 'Bia' }],
    ['@Orion, pausar o agente Recepção', 'pause_agent', { agent: 'Recepção' }],
    ['você pode desativar o robô Léo?', 'pause_agent', { agent: 'Léo' }],
    [
      'pause o agente Bia até sexta',
      'pause_agent',
      { agent: 'Bia', until: '2027-01-02T02:59:00.000Z' },
    ],
    [
      'pausa a Bia até 05/01 às 18h',
      'pause_agent',
      { agent: 'Bia', until: '2027-01-05T21:00:00.000Z' },
    ],
    [
      'pause o agente Bia por 2 dias',
      'pause_agent',
      { agent: 'Bia', until: '2026-12-31T13:00:00.000Z' },
    ],
    ['ative o agente Bia', 'activate_agent', { agent: 'Bia' }],
    ['quero reativar a Bia', 'activate_agent', { agent: 'Bia' }],
    ['liga o agente Vendas', 'activate_agent', { agent: 'Vendas' }],
    ['tira a pausa da Bia', 'activate_agent', { agent: 'Bia' }],
    ['cria um contato Ana Souza', 'create_contact', { name: 'Ana Souza' }],
    [
      'crie o contato João da Silva, telefone (11) 99999-0000',
      'create_contact',
      { name: 'João da Silva', phone: '(11) 99999-0000' },
    ],
    [
      'adicionar novo contato: Maria Lima, e-mail maria@loja.com.br',
      'create_contact',
      { name: 'Maria Lima', email: 'maria@loja.com.br' },
    ],
    [
      'cadastra um lead chamado Pedro com telefone 11988887777 e email p@x.com',
      'create_contact',
      { name: 'Pedro', phone: '11988887777', email: 'p@x.com' },
    ],
    [
      'por favor, salve o contato Carlos Eduardo',
      'create_contact',
      { name: 'Carlos Eduardo' },
    ],
    [
      'mude o cargo de Ana Souza para Gerente Comercial',
      'update_contact_fields',
      { contact: 'Ana Souza', fields: { jobTitle: 'Gerente Comercial' } },
    ],
    [
      'atualiza o sobrenome do contato Ana para Lima',
      'update_contact_fields',
      { contact: 'Ana', fields: { lastName: 'Lima' } },
    ],
    [
      'altera o nome do contato Ze para José Antônio',
      'update_contact_fields',
      { contact: 'Ze', fields: { displayName: 'José Antônio' } },
    ],
    [
      'atualize o contato Paula: cargo Diretora',
      'update_contact_fields',
      { contact: 'Paula', fields: { jobTitle: 'Diretora' } },
    ],
    [
      'renomeie o contato Maria L para Maria Lima',
      'update_contact_fields',
      { contact: 'Maria L', fields: { displayName: 'Maria Lima' } },
    ],
    [
      'mova a oportunidade Loja Sul para Proposta',
      'move_opportunity',
      { opportunity: 'Loja Sul', stage: 'Proposta' },
    ],
    [
      'move o lead da Maria para a etapa Negociação',
      'move_opportunity',
      { opportunity: 'Maria', stage: 'Negociação' },
    ],
    [
      'passa o João Pedro para Fechamento',
      'move_opportunity',
      { opportunity: 'João Pedro', stage: 'Fechamento' },
    ],
    [
      'coloque a oportunidade Clínica Vida na etapa Qualificação',
      'move_opportunity',
      { opportunity: 'Clínica Vida', stage: 'Qualificação' },
    ],
    [
      'avançar Padaria Central para Visita Agendada',
      'move_opportunity',
      { opportunity: 'Padaria Central', stage: 'Visita Agendada' },
    ],
    [
      'marque uma reunião com João Silva amanhã às 15h',
      'create_appointment',
      {
        title: 'Reunião com João Silva',
        type: 'meeting',
        contact: 'João Silva',
        startAt: '2026-12-30T18:00:00.000Z',
      },
    ],
    [
      'agende uma ligação com Maria dia 05/01 às 10:30',
      'create_appointment',
      {
        title: 'Ligação com Maria',
        type: 'call',
        contact: 'Maria',
        startAt: '2027-01-05T13:30:00.000Z',
      },
    ],
    [
      'marca reunião com Ana sexta das 14h às 15h30 sobre o orçamento',
      'create_appointment',
      {
        title: 'Reunião sobre o orçamento',
        type: 'meeting',
        contact: 'Ana',
        startAt: '2027-01-01T17:00:00.000Z',
        endAt: '2027-01-01T18:30:00.000Z',
      },
    ],
    [
      'cria um compromisso Revisar proposta hoje às 16h',
      'create_appointment',
      {
        title: 'Revisar proposta',
        type: 'meeting',
        startAt: '2026-12-29T19:00:00.000Z',
      },
    ],
    [
      'marque um follow up com Pedro em 10/01 às 9 horas',
      'create_appointment',
      {
        title: 'Follow-up com Pedro',
        type: 'follow_up',
        contact: 'Pedro',
        startAt: '2027-01-10T12:00:00.000Z',
      },
    ],
    [
      'agenda com Carla depois de amanhã ao meio-dia',
      'create_appointment',
      {
        title: 'Reunião com Carla',
        type: 'meeting',
        contact: 'Carla',
        startAt: '2026-12-31T15:00:00.000Z',
      },
    ],
    [
      'agendar uma chamada com Rui próxima segunda às 8h por 30 min',
      'create_appointment',
      {
        title: 'Ligação com Rui',
        type: 'call',
        contact: 'Rui',
        startAt: '2027-01-04T11:00:00.000Z',
        endAt: '2027-01-04T11:30:00.000Z',
      },
    ],
  ])('%s', (text, intent, args) => {
    expect(parse(text)).toEqual({ kind: 'action', intent, args });
    expect(interpretQuestion(text).intent).toBe('action');
  });

  it.each<[string, string[]]>([
    ['cria um contato', ['name']],
    ['pause o agente', ['agent']],
    ['mova a oportunidade', ['opportunity', 'stage']],
    ['marque uma reunião com João amanhã', ['startAt']],
    ['marque uma reunião com João 31/02 às 10h', ['startAt']],
    // A pause date the rules cannot read is asked, never dropped.
    ['pause a Bia até o fim das férias', ['agent', 'until']],
    ['pause o agente Bia amanhã', ['agent', 'until']],
  ])('incomplete: %s', (text, missing) => {
    const request = parse(text);
    expect(request?.kind).toBe('action');
    expect(missingArgs(request as never)).toEqual(missing);
  });

  it.each<[string, string]>([
    ['paga a fatura', 'payments'],
    ['estorne o pagamento do João', 'payments'],
    ['adiciona um usuário', 'users'],
    ['dê acesso para a Maria', 'users'],
    ['remove o usuário Pedro', 'users'],
    ['troque minha senha', 'integrations'],
    ['desconecta o WhatsApp', 'integrations'],
    ['exclua o contato Ana', 'deletions'],
    ['apaga a oportunidade Loja Sul', 'deletions'],
    ['exporte meus contatos', 'export'],
    ['manda uma planilha com os leads', 'export'],
    ['manda mensagem para o João', 'messages'],
    ['responde o lead Maria', 'messages'],
    ['publica agora', 'publish_now'],
    ['aumente a verba da campanha', 'ad_budget'],
    ['pausa a campanha de janeiro', 'ad_budget'],
  ])('never by chat (D22): %s', (text, area) => {
    expect(parse(text)).toEqual({ kind: 'forbidden', area });
  });

  const FRIDAY = '2027-01-01';
  const TOMORROW = '2026-12-30';

  // D23 — the orders of F10 in Portuguese, read without AI.
  it.each<[string, string, Record<string, unknown>]>([
    [
      'crie a tarefa revisar o orçamento para sexta',
      'create_task',
      { title: 'revisar o orçamento', plannedDate: FRIDAY },
    ],
    [
      'cria uma tarefa para ligar para a Ana amanhã',
      'create_task',
      { title: 'ligar para a Ana', plannedDate: TOMORROW },
    ],
    [
      'quero criar uma tarefa: fechar o mês',
      'create_task',
      { title: 'fechar o mês' },
    ],
    ['anote uma tarefa', 'create_task', {}],
    ['conclui a tarefa de revisão', 'complete_task', { task: 'revisão' }],
    [
      'finalize a tarefa Enviar briefing',
      'complete_task',
      { task: 'Enviar briefing' },
    ],
    [
      'marque a tarefa Enviar briefing como concluída',
      'complete_task',
      { task: 'Enviar briefing' },
    ],
    [
      'remarca a reunião com Ana para sexta',
      'reschedule_appointment',
      { appointment: 'Ana', plannedDate: FRIDAY },
    ],
    [
      'reagende a visita de amanhã para sexta às 15h',
      'reschedule_appointment',
      { targetDate: TOMORROW, plannedDate: FRIDAY, plannedTime: '15:00' },
    ],
    [
      'adie a ligação com Ana Souza para às 16h30',
      'reschedule_appointment',
      { appointment: 'Ana Souza', plannedTime: '16:30' },
    ],
    [
      'crie um post no Instagram para sexta às 10h: Promoção de verão',
      'create_content',
      {
        caption: 'Promoção de verão',
        channels: ['instagram'],
        plannedDate: FRIDAY,
        plannedTime: '10:00',
      },
    ],
    [
      'criar um post para o face e o insta amanhã com a legenda "Chegou!"',
      'create_content',
      {
        caption: 'Chegou!',
        channels: ['instagram', 'facebook'],
        plannedDate: TOMORROW,
      },
    ],
    [
      'faça um reels no tiktok',
      'create_content',
      { channels: ['tiktok'], format: 'reel' },
    ],
    [
      'criar carrossel no linkedin dia 05/01',
      'create_content',
      { channels: ['linkedin'], format: 'carousel', plannedDate: '2027-01-05' },
    ],
    [
      'criar post no insta: responda nosso whatsapp e exporte sua rotina',
      'create_content',
      {
        caption: 'responda nosso whatsapp e exporte sua rotina',
        channels: ['instagram'],
      },
    ],
    [
      'envie o post Promoção de verão para aprovação',
      'send_for_approval',
      { content: 'Promoção de verão' },
    ],
    [
      'manda o post de amanhã para o cliente aprovar',
      'send_for_approval',
      { targetDate: TOMORROW },
    ],
    ['envie essa para aprovação', 'send_for_approval', {}],
    [
      'programe o post Promoção de verão para sexta às 10h',
      'schedule_publication',
      {
        content: 'Promoção de verão',
        plannedDate: FRIDAY,
        plannedTime: '10:00',
      },
    ],
    ['publica o post sexta', 'schedule_publication', { plannedDate: FRIDAY }],
    [
      'agende esse post para amanhã às 9h',
      'schedule_publication',
      { plannedDate: TOMORROW, plannedTime: '09:00' },
    ],
    ['aprova a peça do Natal', 'approve', { content: 'Natal' }],
    [
      'Orion, aprove a peça Promoção de verão',
      'approve',
      { content: 'Promoção de verão' },
    ],
    [
      'peça alteração na peça Natal: trocar a foto',
      'request_changes',
      { content: 'Natal', comment: 'trocar a foto' },
    ],
    ['reprove o post de amanhã', 'request_changes', { targetDate: TOMORROW }],
    [
      'pedir ajuste: a cor está errada',
      'request_changes',
      { comment: 'a cor está errada' },
    ],
  ])('F10: %s', (text, intent, args) => {
    expect(parse(text)).toEqual({ kind: 'action', intent, args });
  });

  it('keeps the caption as typed, line breaks included', () => {
    expect(
      parse('criar post no insta:\nLinha um  com espaços\n\n#verão'),
    ).toMatchObject({
      args: { caption: 'Linha um  com espaços\n\n#verão' },
    });
  });

  it.each<[string, Record<string, unknown>]>([
    [
      'Promoção de verão no insta',
      { caption: 'Promoção de verão no insta', channels: ['instagram'] },
    ],
    [
      'publica amanhã no insta: Oi',
      { caption: 'Oi', channels: ['instagram'], plannedDate: TOMORROW },
    ],
    ['programa esse aqui para sexta', { plannedDate: FRIDAY }],
  ])('with a file it is a new piece: %s', (text, args) => {
    expect(
      parseAction(text, {
        timeZone: 'America/Sao_Paulo',
        now,
        hasAttachment: true,
      }),
    ).toEqual({ kind: 'action', intent: 'create_content', args });
  });

  it.each(['cancela o compromisso das 15h', 'desmarque a reunião com Ana'])(
    'never by chat yet: %s',
    (text) => {
      expect(parse(text)).toEqual({ kind: 'later' });
    },
  );

  it('asking what waits for approval stays a question', () => {
    expect(parse('o que tenho para aprovar?')).toBeNull();
    expect(parse('minhas tarefas de hoje')).toBeNull();
  });

  it.each([
    'meus prazos',
    'como criar um contato?',
    'quantas passagens para humano hoje?',
    'me manda o pix',
    'manda o contrato',
    'agenda de amanhã',
    'quais reuniões tenho na sexta?',
    'por que as vendas caíram?',
    'muda o tema para escuro',
    'ativa o modo escuro',
    'liga para o João',
    'passa para um atendente',
  ])('not an order it knows: %s', (text) => {
    expect(parse(text)).toBeNull();
  });

  it('names the screen in the refusal of each side', () => {
    expect(forbiddenText('users', 'client_area')).toBe(
      'Isso eu não faço por aqui, por segurança. Você consegue fazer em Configurações, em Usuários.',
    );
    expect(forbiddenText('deletions', 'agency')).toBe(
      'Isso eu não faço por aqui, por segurança. Você consegue fazer na tela do próprio item.',
    );
  });
});

describe('the model’s answer (layer 2)', () => {
  it('keeps only known actions and arguments', () => {
    expect(
      readModelAction('create_contact', {
        name: 'Ana',
        contactId: 'x',
        tenantId: 'y',
        role: 'owner',
      }),
    ).toEqual({
      kind: 'action',
      intent: 'create_contact',
      args: { name: 'Ana' },
    });
    expect(
      readModelAction('update_contact_fields', {
        contact: 'Ana',
        fields: { jobTitle: 'CEO', email: 'x@y.com' },
      }),
    ).toMatchObject({ args: { fields: { jobTitle: 'CEO' } } });
    for (const name of ['delete_contact', 'publish_now', 'other', undefined])
      expect(readModelAction(name, { name: 'Ana' })).toBeNull();
    expect(readModelAction('forbidden', { area: 'payments' })).toEqual({
      kind: 'forbidden',
      area: 'payments',
    });
  });

  it('refuses a time without a zone', () => {
    expect(
      readModelAction('create_appointment', {
        title: 'Reunião',
        startAt: '2027-01-05T10:00:00',
      }),
    ).toMatchObject({ args: { title: 'Reunião' } });
    expect(
      readModelAction('create_appointment', {
        startAt: '2027-01-05T10:00:00-03:00',
      }),
    ).toMatchObject({ args: { startAt: '2027-01-05T10:00:00-03:00' } });
  });

  it('only an action carries a request', () => {
    expect(
      parseClassification(
        '{"intent":"invoices","action":"create_contact","args":{"name":"A"}}',
      ),
    ).toEqual({ intent: 'invoices', period: 'today' });
    expect(
      parseClassification(
        '{"intent":"action","action":"create_contact","args":{"name":"A"}}',
      ).request,
    ).toMatchObject({ intent: 'create_contact' });
  });
});

describe('F10 asked to an agent (D24)', () => {
  const service = new OrionActionService(
    {} as never,
    {} as never,
    {} as never,
    { timeZone: 'America/Sao_Paulo' } as never,
    {} as never,
  );

  it.each([
    'crie a tarefa revisar o orçamento',
    'aprove a peça Natal',
    'programe o post Natal para sexta às 10h',
  ])(
    'is not the agent’s area, before any record or model: %s',
    async (text) => {
      const reply = await service.handle({
        access: { kind: 'agency', permission: {} as never },
        ctx: { tenantId: 't' },
        surface: 'operations_room',
        text,
        requestKey: 'k',
        firstName: null,
        agent: { id: 'a', name: 'Bia', status: 'active', channelIds: [] },
        supportsActions: true,
        classify: () => Promise.reject(new Error('no model')),
      });
      expect(reply?.text).toBe(NOT_MY_AREA_TEXT);
    },
  );
});
