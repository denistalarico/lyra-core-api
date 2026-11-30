// PRIV-03 — the shared notices of the Lyra Platform (LeadFlow + Social), pt-BR / BR.
//
// The backend registry (`leadflow_telemetry_consent_notices`) is the ONLY source
// of the legal text every surface renders. These constants are what the seed
// writes as NEW versions; earlier versions are never rewritten (version + hash
// binding, D-4).
//
// Legal status (PRIV-D21, 30/11/2026): the owner recorded the legal review as
// concluded — essential, contribution v4, Privacy Policy and Terms approved.
// Essential v3 (= v2 + the Terms/Policy declaration the review required) and
// the marketing opt-in v1 are seeded `approved`; contribution v4 is promoted
// in place (`legal_review_status` is the one mutable column). Essential v2
// stays `provisional` as history.
//
// Body format (rendered by the shared UI as plain text, never as HTML):
//   `## Título`  → section heading
//   `- item`     → list item
//   blank line   → paragraph break
// The last section (`## Declaração`) carries the exact sentences the person
// ticks — ONE checkbox per paragraph, all required — so every statement is
// part of the hashed document.
//
// Every factual claim below was checked against the code (docs/legal/
// privacy-experience-legal.md §3). The disclosure parameters, the retention and
// the categories are asserted against the implementation by
// `privacy-notice-texts.spec.ts`, so a configuration change that would make the
// text materially wrong fails the build instead of shipping silently.

import { createHash } from 'node:crypto';
import { CONTRIBUTION_NOTICE_CATEGORIES } from './privacy-core/privacy-contribution';

export const NOTICE_DECLARATION_HEADING = '## Declaração';

// ------------------------------------------------ essential (shared) — v2

export const PLATFORM_ESSENTIAL_NOTICE_V2_VERSION = 2;
export const PLATFORM_ESSENTIAL_NOTICE_V2_TITLE =
  'Tratamento de dados essenciais';

export const PLATFORM_ESSENTIAL_NOTICE_V2_BODY = `Lyra Platform — LeadFlow e Social.

A Lyra Platform, desenvolvida e operada pela Visual Web Digital Brasil LTDA, sob a marca Talarico Labs, integra soluções de gestão de relacionamento, atendimento, automação, marketing digital e inteligência artificial.

Para disponibilizar seus serviços, a plataforma necessita coletar, armazenar e processar determinadas informações relacionadas à operação da sua empresa.

## Quais informações são tratadas?

De acordo com os produtos contratados, integrações conectadas e funcionalidades habilitadas, o tratamento poderá incluir:

- Dados cadastrais e informações empresariais;
- Informações de contatos, clientes e oportunidades comerciais;
- Mensagens, históricos de atendimento e registros de comunicação;
- Documentos, imagens, vídeos, áudios e demais arquivos;
- Informações de formulários, agendamentos e automações;
- Informações de contas, perfis e canais digitais conectados;
- Planejamentos, publicações, materiais criativos e registros de aprovação;
- Informações sobre campanhas publicitárias, investimentos e resultados;
- Indicadores de desempenho, atendimento, engajamento e conversão;
- Configurações e informações utilizadas por recursos de inteligência artificial;
- Registros técnicos necessários à operação, segurança e auditoria da plataforma.

## Para quais finalidades?

Essas informações são utilizadas para:

- Disponibilizar e executar os serviços contratados;
- Organizar atendimentos e relacionamentos comerciais;
- Executar automações e agentes de inteligência artificial;
- Planejar, produzir e gerenciar conteúdos e campanhas;
- Processar informações provenientes das integrações autorizadas;
- Gerar análises, recomendações e inteligência específicas para sua empresa;
- Garantir a segurança, a integridade e o funcionamento da plataforma;
- Prestar suporte técnico e cumprir obrigações legais e contratuais aplicáveis.

## Como protegemos suas informações?

A Lyra utiliza mecanismos de separação lógica dos contextos empresariais, controles de acesso e permissões para proteger as informações de cada empresa.

Determinadas funcionalidades poderão envolver o processamento de informações por fornecedores de infraestrutura, comunicação, publicidade e inteligência artificial, inclusive localizados em outros países, conforme as condições descritas na Política de Privacidade.

A Talarico Labs não comercializa dados pessoais ou informações empresariais identificáveis dos seus clientes.

O tratamento de dados essenciais não autoriza automaticamente a utilização dessas informações para inteligência coletiva ou treinamento de modelos próprios da Lyra.

## Por que este aceite é necessário?

O tratamento de determinadas informações é indispensável à prestação dos serviços da Lyra Platform.

Este aviso abrange os produtos LeadFlow e Social, independentemente dos produtos atualmente contratados pela sua empresa. Somente serão tratados os dados necessários às funcionalidades efetivamente habilitadas e às finalidades aplicáveis.

Sem a ciência e o aceite destas condições, a utilização dos produtos não poderá ser liberada neste contexto empresarial.

Para conhecer as condições completas de tratamento, armazenamento, compartilhamento, retenção e exercício de direitos, consulte nossos Termos de Uso e nossa Política de Privacidade.

Solicitações relacionadas à privacidade poderão ser encaminhadas para privacy@lyrasuite.com.

${NOTICE_DECLARATION_HEADING}

Declaro que possuo autoridade para representar esta empresa, que li e compreendi as condições de tratamento de dados essenciais da Lyra Platform e que aceito as condições necessárias à utilização dos serviços.`;

// ------------------------------------------------ essential (shared) — v3
// v2 unchanged plus a second, separate declaration on the Terms of Use and
// the Privacy Policy (its own checkbox).

export const PLATFORM_ESSENTIAL_NOTICE_V3_VERSION = 3;
export const PLATFORM_ESSENTIAL_NOTICE_V3_TITLE =
  PLATFORM_ESSENTIAL_NOTICE_V2_TITLE;
export const PLATFORM_ESSENTIAL_TERMS_DECLARATION =
  'Declaro que li e concordo com os Termos de Uso e com a Política de Privacidade da Lyra Platform.';
export const PLATFORM_ESSENTIAL_NOTICE_V3_BODY = `${PLATFORM_ESSENTIAL_NOTICE_V2_BODY}

${PLATFORM_ESSENTIAL_TERMS_DECLARATION}`;

// ---------------------------------- optional marketing opt-in (shared) — v1

export const PLATFORM_MARKETING_NOTICE_V1_VERSION = 1;
export const PLATFORM_MARKETING_NOTICE_V1_TITLE =
  'Comunicações de marketing da Lyra';

export const PLATFORM_MARKETING_NOTICE_V1_BODY = `Participação voluntária — comunicações da Lyra Platform.

Com a sua autorização, a Talarico Labs poderá enviar comunicações de marketing sobre a Lyra Platform e seus produtos.

## O que poderá ser enviado?

- Novidades, lançamentos e melhorias dos produtos da Lyra Platform;
- Conteúdos educativos, materiais e convites para eventos e webinars;
- Ofertas, condições comerciais e pesquisas de satisfação.

## Como as comunicações serão enviadas?

As comunicações poderão ser enviadas por e-mail e pelos demais canais de contato cadastrados para esta empresa na Lyra Platform.

Para esta finalidade são utilizados somente dados de contato e cadastrais da empresa e de seus usuários. Contatos, leads, mensagens, conversas e campanhas da sua operação não são utilizados.

## Sua empresa permanece no controle

A autorização é voluntária e não interfere no acesso às funcionalidades contratadas.

Comunicações operacionais, de segurança e relacionadas à conta continuam sendo enviadas independentemente desta autorização.

A autorização poderá ser revogada a qualquer momento nas configurações de privacidade da Lyra Platform, por um usuário autorizado. Cada comunicação de marketing também oferecerá uma opção de descadastramento.

A Talarico Labs não vende nem cede esses dados de contato a terceiros para fins de marketing.

${NOTICE_DECLARATION_HEADING}

Autorizo o recebimento de comunicações de marketing da Lyra Platform e da Talarico Labs, nos canais e condições descritos neste aviso.`;

// ------------------------------------- optional contribution (shared) — v4

export const PLATFORM_CONTRIBUTION_NOTICE_V4_VERSION = 4;
export const PLATFORM_CONTRIBUTION_NOTICE_V4_TITLE =
  'Contribuição para a inteligência da Lyra';
/** What the notice states; asserted against the implementation. */
export const PLATFORM_CONTRIBUTION_NOTICE_V4_RETENTION_DAYS = 90;
export const PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES = 10;
export const PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_ORGANIZATIONS = 3;
/** Exactly the PRIV-02 allowlists (metrics + cohort dimensions). */
export const PLATFORM_CONTRIBUTION_NOTICE_V4_CATEGORIES: readonly string[] =
  CONTRIBUTION_NOTICE_CATEGORIES;

export const PLATFORM_CONTRIBUTION_NOTICE_V4_BODY = `Participação voluntária — LeadFlow e Social.

A Lyra Platform está em constante evolução. Com a sua autorização, indicadores estatísticos da operação da sua empresa poderão contribuir para o desenvolvimento de soluções mais inteligentes, análises avançadas e referências de desempenho de mercado.

## Quais informações poderão ser utilizadas?

A contribuição é limitada a determinadas categorias de indicadores operacionais e estatísticos, incluindo:

- Quantidade de automações executadas;
- Indicadores de sucesso e falha de automações;
- Investimentos em campanhas publicitárias da Meta;
- Quantidade de impressões, cliques e cliques em links;
- Quantidade agregada de leads gerados em campanhas da Meta;
- Categorias de negócio, destino de campanha, origem publicitária e moeda necessárias às análises comparativas.

Somente serão utilizados indicadores provenientes de fontes elegíveis e autorizadas.

## Como essas informações são protegidas?

Os indicadores são armazenados de forma pseudonimizada. Isso significa que a identificação direta da sua empresa é substituída por um identificador interno.

O vínculo entre esse identificador e sua empresa é mantido separadamente, permitindo o gerenciamento, a revogação e a exclusão das contribuições.

Os resultados comparativos são submetidos a mecanismos de proteção estatística, incluindo requisitos mínimos de participação, diversidade entre organizações, arredondamento de valores e supressão de amostras insuficientes.

Atualmente, os critérios mínimos para divulgação de benchmarks incluem a participação de pelo menos ${PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_COMPANIES} empresas pertencentes a ${PLATFORM_CONTRIBUTION_NOTICE_V4_MIN_ORGANIZATIONS} organizações independentes, além dos demais controles de proteção aplicáveis.

Esses mecanismos têm como objetivo reduzir o risco de identificação dos participantes e de exposição de resultados individuais.

## Para quais finalidades?

As contribuições poderão ser utilizadas para:

- Aprimorar os serviços e funcionalidades da Lyra;
- Identificar tendências e padrões de desempenho;
- Desenvolver análises e referências comparativas de mercado;
- Aprimorar sistemas de recomendação e inteligência operacional;
- Desenvolver estudos, relatórios e produtos de inteligência estatística.

Os produtos de inteligência estatística resultantes dessas análises poderão ser disponibilizados ou comercializados pela Talarico Labs, observadas as medidas de proteção, as finalidades autorizadas e as restrições legais e contratuais aplicáveis.

A Talarico Labs não comercializará dados identificáveis ou contribuições individuais da sua empresa.

## O que não faz parte desta contribuição?

Esta autorização não inclui:

- Nomes, telefones, e-mails ou listas de contatos;
- Conteúdo de mensagens e conversas privadas;
- Dados pessoais sensíveis;
- Documentos, imagens, áudios ou vídeos privados;
- Materiais criativos exclusivos;
- Credenciais e informações de acesso;
- Instruções privadas ou respostas de agentes de inteligência artificial;
- Dados provenientes das integrações com serviços do Google.

Esta autorização não abrange o treinamento ou ajuste de modelos próprios de inteligência artificial. Essa finalidade dependerá de autorização específica, caso venha a ser disponibilizada futuramente.

## Sua empresa permanece no controle

A participação é inteiramente voluntária.

A recusa não interfere no acesso às funcionalidades contratadas, incluindo agentes de inteligência artificial, análises, recomendações e inteligência relacionadas à própria empresa.

A autorização poderá ser revogada a qualquer momento, diretamente nas configurações de privacidade da Lyra Platform, por um usuário autorizado.

A revogação interromperá novas contribuições. Os indicadores anteriormente coletados poderão permanecer armazenados e utilizados para as finalidades originalmente autorizadas, durante o período de retenção aplicável de até ${PLATFORM_CONTRIBUTION_NOTICE_V4_RETENTION_DAYS} dias, observadas as obrigações legais pertinentes.

Caso deseje excluir as contribuições anteriores ainda vinculáveis à sua empresa, utilize a opção de exclusão disponível nas configurações de privacidade.

Ao participar, sua empresa contribui para o desenvolvimento de uma plataforma cada vez mais inteligente, preservando a confidencialidade das informações que não integram esta autorização.

${NOTICE_DECLARATION_HEADING}

Autorizo voluntariamente a utilização dos indicadores estatísticos descritos neste aviso para o desenvolvimento, aprimoramento e exploração comercial dos produtos de inteligência estatística da Lyra Platform, nos limites e condições apresentados.`;

/** sha256 of the exact body — the same function every notice version uses. */
export function noticeBodyContentHash(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}
