import { LeadFlowAgentType } from '../enums/leadflow-agent-type.enum';
import {
  AGENT_INTENTS,
  type AgentIntent,
  type AgentRedirectMode,
} from './agent-scope.catalog';

/**
 * The commercial actions an agent decision may resolve to.
 *
 * Mirrors the action-plan vocabulary the inbox runtime enforces
 * (`BusinessModeActionPlanner`). Kept here, on the agent side, so the role
 * policy is the single place that decides which of them a given agent type may
 * even attempt — rather than the runtime hard-coding one list for every agent.
 */
export type AgentDecisionActionType =
  | 'set_stage'
  | 'add_tag'
  | 'set_summary'
  | 'set_service'
  | 'set_urgency'
  | 'set_fact'
  | 'close'
  | 'handoff'
  | 'request_appointment'
  | 'schedule_appointment';

/**
 * What one agent type is for, and the actions its decisions may resolve to.
 *
 * This formalises "role" per agent type: the objective it pursues, the
 * operator-facing title, and the exact set of commercial actions it is allowed
 * to attempt. It is the policy the audit calls for — a validated decision that
 * proposes an action outside this set is refused, rather than silently carried
 * out because the runtime offered every action to every agent.
 *
 * `canProposeStageTransition` is derived from the action set (it is exactly
 * `set_stage ∈ allowedDecisionActions`) but stated explicitly because the
 * runtime reads it directly when narrowing what it offers the model.
 */
export interface AgentRolePolicy {
  type: LeadFlowAgentType;
  /** Operator-facing role name. SDR for qualifier, Closer for sales, etc. */
  roleTitle: string;
  /** One line describing what the role pursues. */
  objective: string;
  allowedDecisionActions: readonly AgentDecisionActionType[];
  canProposeStageTransition: boolean;
  /** How replies are shaped. Compiled into the trusted `agent_role` layer. */
  conversationStyle: AgentConversationStyle;
  ctaPolicy: AgentCtaPolicy;
  /**
   * Whether a confirmed interest in scheduling hands the conversation off at
   * once. It only applies where the Business Mode also schedules (diagnosis,
   * quote, meeting); a support or order-taking agent answers instead.
   */
  appointmentHandoff: boolean;
  /** Which subjects the role handles and what happens to the others. */
  scope: AgentRoleScope;
  /**
   * The `close_reason` values this role may propose, when narrower than every
   * reason the runtime knows (`AGENT_CLOSE_REASONS`). Absent: all of them. The
   * runtime refuses any other, and the trusted role layer tells the model.
   */
  closeReasons?: readonly AgentCloseReason[];
}

export type AgentCloseReason =
  | 'not_a_lead'
  | 'mistake'
  | 'out_of_scope'
  | 'lost'
  | 'archived';

/** What each close reason means, as the model reads it in the role layer. */
export const AGENT_CLOSE_REASON_LABELS: Record<AgentCloseReason, string> = {
  not_a_lead: 'não é um lead (spam, fornecedor, parceiro, conversa pessoal)',
  mistake: 'engano ou número errado',
  out_of_scope: 'pede algo que a empresa não oferece',
  lost: 'recusou claramente ou perdeu o interesse',
  archived: 'conversa a arquivar sem perda comercial',
};

/**
 * The subject matrix of a role (§4.11): support does not sell, sales does not
 * provide support. Trusted catalog data, not editable by the operator; the
 * operator only chooses how the subjects outside it are redirected.
 */
export interface AgentRoleScope {
  /** Subjects the role answers. `other` is always among them. */
  handles: readonly AgentIntent[];
  /**
   * How a subject outside `handles` is redirected until the operator chooses.
   * `inform_channel` needs the company's text; without it the runtime falls
   * back to a person, never to silence.
   */
  defaultRedirect: AgentRedirectMode;
}

export interface AgentConversationStyle {
  /** Soft target for one reply, in characters. Not enforced by the backend. */
  replyChars: number;
  /** Questions per message the role aims for; the backend hard limit is 2. */
  questionsPerMessage: 1 | 2;
  guidance: string;
}

export interface AgentCtaPolicy {
  /**
   * Agent replies after which, with the minimum context available, the
   * decision must carry a CTA. `null`: never required for this role.
   * `'playbook'`: the Business Mode playbook decides (custom agents).
   */
  requiredAfterReplies: number | null | 'playbook';
  guidance: string;
}

// Every role may summarise, set urgency, tag, extract facts and hand off — these
// are observation and escalation, harmless regardless of role. What a role gates
// is the commercially significant writes: advancing the stage, setting the
// service, and closing the opportunity.
const BASE_ACTIONS: readonly AgentDecisionActionType[] = [
  'add_tag',
  'set_summary',
  'set_urgency',
  'set_fact',
  'handoff',
];

function policy(
  type: LeadFlowAgentType,
  roleTitle: string,
  objective: string,
  commercialActions: readonly AgentDecisionActionType[],
  conversation: {
    style: AgentConversationStyle;
    cta: AgentCtaPolicy;
    appointmentHandoff: boolean;
    scope: AgentRoleScope;
    closeReasons?: readonly AgentCloseReason[];
  },
): AgentRolePolicy {
  const allowedDecisionActions = [
    ...BASE_ACTIONS,
    ...commercialActions.filter((action) => !BASE_ACTIONS.includes(action)),
  ];
  return {
    type,
    roleTitle,
    objective,
    allowedDecisionActions,
    canProposeStageTransition: allowedDecisionActions.includes('set_stage'),
    conversationStyle: conversation.style,
    ctaPolicy: conversation.cta,
    appointmentHandoff: conversation.appointmentHandoff,
    scope: conversation.scope,
    ...(conversation.closeReasons
      ? { closeReasons: conversation.closeReasons }
      : {}),
  };
}

const SALES_SCOPE: AgentRoleScope = {
  handles: ['sales_interest', 'information', 'other'],
  defaultRedirect: 'inform_channel',
};

export const AGENT_ROLE_POLICIES: Record<LeadFlowAgentType, AgentRolePolicy> = {
  [LeadFlowAgentType.Reception]: policy(
    LeadFlowAgentType.Reception,
    'Recepção',
    'Receber, entender a intenção inicial e direcionar o contato.',
    [],
    {
      style: {
        replyChars: 300,
        questionsPerMessage: 1,
        guidance:
          'respostas curtas e acolhedoras; entenda o que a pessoa procura e direcione, sem conduzir venda nem qualificação longa.',
      },
      cta: {
        requiredAfterReplies: null,
        guidance:
          'não é obrigatório apresentar CTA; quando a intenção estiver clara, ofereça o próximo passo ou proponha handoff.',
      },
      appointmentHandoff: true,
      scope: {
        handles: ['information', 'other'],
        defaultRedirect: 'handoff_team',
      },
    },
  ),
  // SDR: separates hot from cold. It discards what is not a lead and hands the
  // hot one to the team; it does not sell, so objections are not its to treat.
  [LeadFlowAgentType.Qualifier]: policy(
    LeadFlowAgentType.Qualifier,
    'SDR',
    'Separar lead quente de lead frio: entender fit, necessidade e urgência, encerrar o que não é lead ou não tem fit e passar o lead quente para a equipe.',
    ['set_stage', 'set_service', 'close', 'request_appointment'],
    {
      style: {
        replyChars: 350,
        questionsPerMessage: 1,
        guidance:
          'texto curto de WhatsApp, com microvalidações naturais; pergunte pelo próximo campo essencial ausente. Você qualifica, não vende: não argumente, não negocie e não trate objeções (preço, prazo, concorrente, dúvida sobre o resultado); ao surgir uma, registre-a e chame uma pessoa (handoff) para tratá-la.',
      },
      cta: {
        requiredAfterReplies: 3,
        guidance:
          'lead quente é o que tem necessidade clara, encaixa no que a empresa oferece e quer avançar (pede valor, proposta, horário ou próximo passo): com contexto mínimo, apresente o CTA e chame uma pessoa (handoff) em vez de conduzir a venda. Lead frio é o que não tem fit, não é lead ou recusa: encerre com close_reason quando close for permitido, sem insistir.',
      },
      appointmentHandoff: true,
      scope: SALES_SCOPE,
      closeReasons: ['not_a_lead', 'mistake', 'out_of_scope', 'lost'],
    },
  ),
  [LeadFlowAgentType.Scheduler]: policy(
    LeadFlowAgentType.Scheduler,
    'Agendamento',
    'Conduzir o lead até um agendamento confirmado.',
    ['set_stage'],
    {
      style: {
        replyChars: 350,
        questionsPerMessage: 1,
        guidance:
          'respostas curtas e práticas, focadas em levar ao agendamento.',
      },
      cta: {
        requiredAfterReplies: 2,
        guidance:
          'convide para agendar assim que houver contexto mínimo; não prolongue a conversa.',
      },
      appointmentHandoff: true,
      scope: {
        handles: [
          'sales_interest',
          'order_or_reservation_status',
          'information',
          'other',
        ],
        defaultRedirect: 'inform_channel',
      },
    },
  ),
  // Closer: takes the lead the SDR (or the reception) hands over and drives it to
  // the close, treating objections. Keeps every close reason.
  [LeadFlowAgentType.Sales]: policy(
    LeadFlowAgentType.Sales,
    'Closer',
    'Conduzir a venda consultiva do lead qualificado: apresentar valor, tratar objeções e levar ao fechamento.',
    [
      'set_stage',
      'set_service',
      'close',
      'request_appointment',
      'schedule_appointment',
    ],
    {
      style: {
        replyChars: 500,
        questionsPerMessage: 2,
        guidance:
          'respostas de tamanho médio; explique valor e trate objeções (preço, prazo, concorrente, dúvida sobre o resultado) com base no contexto da empresa, sem pressão indevida e sem prometer o que o contexto não diz.',
      },
      cta: {
        requiredAfterReplies: 4,
        guidance:
          'com contexto mínimo e as objeções tratadas, apresente um CTA concreto de avanço ou fechamento; se o lead recusar claramente depois disso, encerre sem insistir.',
      },
      appointmentHandoff: true,
      scope: SALES_SCOPE,
    },
  ),
  [LeadFlowAgentType.Support]: policy(
    LeadFlowAgentType.Support,
    'Suporte',
    'Responder dúvidas e resolver pedidos simples, escalando quando necessário.',
    [],
    {
      style: {
        replyChars: 900,
        questionsPerMessage: 2,
        guidance:
          'respostas completas e claras; para procedimentos, use passos numerados curtos e confirme se a dúvida foi resolvida.',
      },
      cta: {
        requiredAfterReplies: null,
        guidance:
          'não ofereça CTA comercial por iniciativa própria; o objetivo é resolver. Se não conseguir resolver depois de duas tentativas, proponha handoff.',
      },
      appointmentHandoff: false,
      scope: {
        handles: [
          'support_request',
          'order_or_reservation_status',
          'information',
          'other',
        ],
        defaultRedirect: 'inform_channel',
      },
    },
  ),
  // Operator-facing name is "Receber pedidos"; the enum keeps `concierge` so no
  // stored agent changes type.
  [LeadFlowAgentType.Concierge]: policy(
    LeadFlowAgentType.Concierge,
    'Receber pedidos',
    'Registrar pedidos e solicitações com todas as informações necessárias, confirmar um resumo com o cliente e passar para a equipe.',
    ['request_appointment'],
    {
      style: {
        replyChars: 500,
        questionsPerMessage: 1,
        guidance:
          'colete as informações do pedido uma de cada vez, na ordem do playbook; com tudo em mãos, envie um resumo organizado (até ~900 caracteres) e peça confirmação.',
      },
      cta: {
        requiredAfterReplies: null,
        guidance:
          'não force CTA; depois que o cliente confirmar o resumo, proponha handoff para a equipe dar sequência, sem prometer prazo que não esteja no contexto.',
      },
      appointmentHandoff: false,
      scope: {
        handles: [
          'sales_interest',
          'order_or_reservation_status',
          'information',
          'other',
        ],
        defaultRedirect: 'inform_channel',
      },
    },
  ),
  // A custom agent has no fixed archetype; it is developer-configured, so the
  // policy stays permissive (every action) rather than second-guessing it, and
  // the CTA requirement stays the Business Mode playbook's.
  [LeadFlowAgentType.Custom]: policy(
    LeadFlowAgentType.Custom,
    'Personalizado',
    'Objetivo definido pela configuração do agente.',
    ['set_stage', 'set_service', 'close'],
    {
      style: {
        replyChars: 500,
        questionsPerMessage: 2,
        guidance:
          'texto de chat claro e direto, no tamanho que a pergunta pede.',
      },
      cta: {
        requiredAfterReplies: 'playbook',
        guidance:
          'quando houver contexto mínimo, apresente um CTA concreto sem prolongar a conversa.',
      },
      appointmentHandoff: true,
      scope: { handles: AGENT_INTENTS, defaultRedirect: 'handoff_team' },
    },
  ),
};

/**
 * The role policy for an agent type, falling back to the permissive custom
 * policy for an unknown value — an unrecognised type must not silently lose the
 * ability to act, only a recognised restrictive one narrows it.
 */
export function resolveAgentRolePolicy(
  type: string | null | undefined,
): AgentRolePolicy {
  return (
    AGENT_ROLE_POLICIES[type as LeadFlowAgentType] ??
    AGENT_ROLE_POLICIES[LeadFlowAgentType.Custom]
  );
}
