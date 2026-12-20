import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';
import { isLinearAttendanceFlow } from './agent-attendance.catalog';
import {
  ATTENDANCE_FLOW_MODELS,
  attendanceQualificationFields,
  findAttendanceStepTemplate,
  type AttendanceFlow,
  type AttendanceFlowBranch,
  type AttendanceFlowCollect,
  type AttendanceFlowNode,
} from './attendance-flow.catalog';

/**
 * The flow the editor starts from when an operator turns the flow on for the
 * first time: a proposal for the agent's type in the company's Business Mode,
 * built only from the catalogs (never asking the operator anything the system
 * already knows). The runtime never reads it: a flow only runs once it was
 * saved, so no existing agent changes behaviour because this exists.
 *
 * The shape depends on the type. The Business Mode only changes what is
 * collected (the mode's own qualification fields) and, for restaurants, which
 * ready-made model is used. Ids are fixed so "still the default" can be told
 * by comparing the flow with this function's result.
 */

const GENERAL_FALLBACK_FIELD: AttendanceFlowCollect = {
  key: 'need',
  label: 'O que o contato precisa',
};

function qualificationFields(
  businessMode: string | null | undefined,
  max: number,
): AttendanceFlowCollect[] {
  const picked = attendanceQualificationFields(businessMode)
    .filter((field) => field.required)
    .slice(0, max)
    .map(({ key, label }) => ({ key, label }));
  return picked.length ? picked : [GENERAL_FALLBACK_FIELD];
}

function node(
  id: string,
  type: AttendanceFlowNode['type'],
  title: string,
  extra: Partial<AttendanceFlowNode> = {},
  templateKey?: string,
): AttendanceFlowNode {
  if (templateKey && !findAttendanceStepTemplate(templateKey))
    throw new Error(`Unknown step template ${templateKey}.`);
  return {
    id,
    type,
    title,
    ...(templateKey ? { templateKey } : {}),
    ...extra,
  };
}

const greeting = () =>
  node('greet', 'greeting', 'Abertura', {}, 'general.greeting');

const handoff = (id: string, reason: string) =>
  node(
    id,
    'handoff',
    'Chamar uma pessoa',
    { handoff: { reason, summaryRequired: true } },
    'general.handoff',
  );

const invite = () => node('invite', 'invite', 'Convite', {}, 'general.invite');

/** Each step points to the next; terminal steps and branches keep their own. */
function chain(nodes: AttendanceFlowNode[]): AttendanceFlowNode[] {
  return nodes.map((item, index) =>
    index < nodes.length - 1 &&
    item.type !== 'branch' &&
    item.type !== 'handoff' &&
    item.type !== 'end'
      ? { ...item, next: nodes[index + 1].id }
      : item,
  );
}

function flowOf(nodes: AttendanceFlowNode[]): AttendanceFlow {
  return { version: 1, entryNodeId: nodes[0].id, nodes };
}

function branch(
  id: string,
  label: string,
  when: string,
  to: string,
): AttendanceFlowBranch {
  return { id, label, when, to };
}

function collect(
  id: string,
  title: string,
  collects: AttendanceFlowCollect[],
  instruction?: string,
): AttendanceFlowNode {
  return node(id, 'collect_info', title, {
    ...(instruction ? { instruction } : {}),
    collects,
  });
}

function modelFlow(key: string): AttendanceFlow | null {
  const model = ATTENDANCE_FLOW_MODELS.find((item) => item.key === key);
  return model ? structuredClone(model.flow) : null;
}

export function defaultAttendanceFlow(
  type: string | null | undefined,
  businessMode: string | null | undefined,
): AttendanceFlow {
  const restaurants = businessMode === 'restaurants_food';
  const agentType = (type ?? LeadFlowAgentType.Custom) as LeadFlowAgentType;

  // "Pedidos e reservas" always runs on a flow, born from the Business Mode's
  // model; modes without a model keep the general Concierge flow below.
  if (
    agentType === LeadFlowAgentType.Concierge &&
    businessMode === 'events_tourism'
  ) {
    const model = modelFlow('events_tourism.hospedagem');
    if (model) return model;
  }

  if (restaurants) {
    const model =
      agentType === LeadFlowAgentType.Reception ||
      agentType === LeadFlowAgentType.Concierge
        ? modelFlow('restaurants_food.order_and_reservation')
        : agentType === LeadFlowAgentType.Scheduler
          ? modelFlow('restaurants_food.reservation_only')
          : null;
    if (model) return model;
  }

  switch (agentType) {
    case LeadFlowAgentType.Reception:
      return receptionFlow(businessMode);
    case LeadFlowAgentType.Qualifier:
      return flowOf(
        chain([
          greeting(),
          collect('qualify', 'Entender o que o contato precisa', [
            ...qualificationFields(businessMode, 3),
          ]),
          invite(),
          handoff('call', 'Lead qualificado para a equipe seguir'),
        ]),
      );
    case LeadFlowAgentType.Scheduler:
      return flowOf(
        chain([
          greeting(),
          collect('need', 'Entender o que o contato precisa', [
            ...qualificationFields(businessMode, 2),
          ]),
          node('schedule', 'schedule', 'Pedir dia e horário'),
          node(
            'summary',
            'confirm_summary',
            'Resumir e confirmar',
            {},
            'general.confirm_summary',
          ),
          handoff('call', 'Solicitação de horário para a equipe confirmar'),
        ]),
      );
    case LeadFlowAgentType.Sales:
      return flowOf(
        chain([
          greeting(),
          collect('need', 'Entender o que o contato procura', [
            ...qualificationFields(businessMode, 2),
          ]),
          node('offer', 'offer', 'Apresentar opções'),
          invite(),
          handoff('call', 'Contato interessado, pronto para a equipe fechar'),
        ]),
      );
    case LeadFlowAgentType.Support:
      return flowOf([
        { ...greeting(), next: 'info' },
        {
          ...node('info', 'inform', 'Responder a dúvida', {}, 'general.inform'),
          next: 'solved',
        },
        node('solved', 'branch', 'Resolveu?', {
          branches: [
            branch(
              'resolved',
              'Resolvido',
              'o contato diz que a dúvida foi resolvida ou agradece',
              'bye',
            ),
            branch(
              'open',
              'Não resolvido',
              'o contato continua com o problema ou pede mais ajuda',
              'call',
            ),
          ],
        }),
        node('bye', 'end', 'Encerrar', {}, 'general.end'),
        handoff('call', 'Dúvida que o agente não conseguiu resolver'),
      ]);
    case LeadFlowAgentType.Concierge:
      return flowOf(
        chain([
          greeting(),
          node('offer', 'offer', 'Apresentar opções'),
          collect('details', 'Coletar os dados do pedido', [
            ...qualificationFields(businessMode, 3),
          ]),
          node(
            'summary',
            'confirm_summary',
            'Resumir e confirmar',
            {},
            'general.confirm_summary',
          ),
          handoff('call', 'Pedido confirmado pelo cliente'),
        ]),
      );
    default:
      return flowOf(
        chain([
          greeting(),
          node('info', 'inform', 'Responder a dúvida', {}, 'general.inform'),
          handoff('call', 'Assunto que o agente não resolve sozinho'),
        ]),
      );
  }
}

/**
 * Roles whose new agents start in the Checklist view: the simple, linear form
 * of the flow (greeting → minimum to collect → invitation → handoff).
 */
const CHECKLIST_TYPES: ReadonlySet<string> = new Set([
  LeadFlowAgentType.Reception,
  LeadFlowAgentType.Qualifier,
  LeadFlowAgentType.Sales,
]);

/**
 * The minimum the Reception and the Qualifier collect: the name plus up to two
 * fields of the Business Mode (the mode's own qualification fields).
 */
function checklistFlow(
  businessMode: string | null | undefined,
  nextStep: AttendanceFlowNode,
  handoffReason: string,
): AttendanceFlow {
  const fields = qualificationFields(businessMode, 6)
    .filter((field) => field.key !== 'lead_name')
    .slice(0, 2);
  return flowOf(
    chain([
      greeting(),
      collect('details', 'Entender o que o contato precisa', [
        { key: 'lead_name', label: 'Nome' },
        ...fields,
      ]),
      nextStep,
      handoff('call', handoffReason),
    ]),
  );
}

/**
 * What a brand-new agent is created with: `mode: 'flow'` and a flow that is
 * already whole, so it works without the operator opening the editor. Reception,
 * Qualification and Sales get the linear checklist (`origin: 'checklist'`); the
 * other roles keep the full default flow.
 * Existing agents never go through here, and the runtime has no fallback.
 */
export function newAgentAttendanceFlow(
  type: string | null | undefined,
  businessMode: string | null | undefined,
): AttendanceFlow {
  const agentType = (type ?? LeadFlowAgentType.Custom) as LeadFlowAgentType;
  if (!CHECKLIST_TYPES.has(agentType))
    return defaultAttendanceFlow(agentType, businessMode);
  const base =
    agentType === LeadFlowAgentType.Reception
      ? checklistFlow(
          businessMode,
          invite(),
          'Contato pronto para a equipe seguir',
        )
      : agentType === LeadFlowAgentType.Qualifier
        ? checklistFlow(
            businessMode,
            node('schedule', 'schedule', 'Solicitar dia e horário'),
            'Solicitação de horário para a equipe confirmar',
          )
        : defaultAttendanceFlow(agentType, businessMode);
  return isLinearAttendanceFlow(base.nodes)
    ? { ...base, origin: 'checklist' }
    : base;
}

function receptionFlow(businessMode: string | null | undefined) {
  const fields = qualificationFields(businessMode, 2).filter(
    (field) => field.key !== 'lead_name',
  );
  return flowOf([
    { ...greeting(), next: 'need' },
    node(
      'need',
      'branch',
      'O que você precisa?',
      {
        branches: [
          branch(
            'question',
            'Dúvida',
            'o contato só quer tirar uma dúvida ou saber informações',
            'info',
          ),
          branch(
            'service',
            'Atendimento',
            'o contato quer contratar, comprar ou ser atendido',
            'details',
          ),
        ],
      },
      'general.what_do_you_need',
    ),
    {
      ...node('info', 'inform', 'Responder a dúvida', {}, 'general.inform'),
      next: 'bye',
    },
    node('bye', 'end', 'Encerrar', {}, 'general.end'),
    {
      ...collect('details', 'Entender o que o contato precisa', [
        { key: 'lead_name', label: 'Nome' },
        ...fields,
      ]),
      next: 'invite',
    },
    { ...invite(), next: 'call' },
    handoff('call', 'Contato pronto para a equipe seguir'),
  ]);
}
