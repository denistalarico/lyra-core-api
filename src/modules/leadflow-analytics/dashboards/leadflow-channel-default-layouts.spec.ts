import {
  DEFAULT_DASHBOARD_NAME,
  defaultLeadFlowLayout,
} from './leadflow-analytics-dashboards.service';
import {
  leadFlowChannelDefaultLayout,
  leadFlowOverviewDefaultLayout,
} from './leadflow-channel-default-layouts';
import {
  DASHBOARD_CHANNEL_IDS,
  parseDashboardLayout,
} from './dashboard-layout.contract';

describe('LeadFlow channel default layouts', () => {
  it('keeps the dashboard tab named Visão Geral and the KPI section named Resumo', () => {
    expect(DEFAULT_DASHBOARD_NAME).toBe('Visão Geral');
    expect(defaultLeadFlowLayout(['overview']).sections[0].title).toBe(
      'Resumo',
    );
  });

  it('uses the configured Visão Geral snapshot for every new scope', () => {
    const layout = leadFlowOverviewDefaultLayout();

    expect(defaultLeadFlowLayout([...DASHBOARD_CHANNEL_IDS])).toEqual(layout);
    expect(parseDashboardLayout(layout)).toEqual(layout);
    expect(
      layout.sections.map((section) => [
        section.channel,
        section.cards.length,
        section.cards.filter((card) => card.highlighted === true).length,
      ]),
    ).toEqual([
      ['overview', 5, 2],
      ['service', 13, 8],
      ['commercial', 11, 3],
      ['lead_quality', 6, 2],
    ]);
  });

  it.each([
    ['service', 'Atendimento', 18, 6],
    ['commercial', 'Comercial', 14, 0],
    ['lead_quality', 'Qualidade dos leads', 7, 2],
    ['automations', 'Automações', 11, 0],
  ] as const)(
    'freezes the configured %s section as the default channel dashboard',
    (channel, title, cardCount, highlightedCount) => {
      const layout = leadFlowChannelDefaultLayout(channel);
      const section = layout.sections[0];

      expect(parseDashboardLayout(layout)).toEqual(layout);
      expect(section).toMatchObject({ channel, title });
      expect(section.cards).toHaveLength(cardCount);
      expect(
        section.cards.filter((card) => card.highlighted === true),
      ).toHaveLength(highlightedCount);
      expect(defaultLeadFlowLayout([channel])).toEqual(layout);
    },
  );

  it('concatenates the frozen sections of several fixed channels (D-AR-7)', () => {
    const layout = defaultLeadFlowLayout(['service', 'commercial']);

    expect(layout.sections).toEqual([
      ...leadFlowChannelDefaultLayout('service').sections,
      ...leadFlowChannelDefaultLayout('commercial').sections,
    ]);
    expect(parseDashboardLayout(layout)).toEqual(layout);
  });

  it('keeps the catalog rule for Resumo and Sugestões next to fixed channels', () => {
    // Every channel but one, so the complete-overview shortcut does not apply.
    const channels = DASHBOARD_CHANNEL_IDS.filter((id) => id !== 'automations');
    const layout = defaultLeadFlowLayout(channels);
    const section = (channel: string) =>
      layout.sections.find((entry) => entry.channel === channel);

    expect(layout.sections.map((entry) => entry.channel)).toEqual(channels);
    expect(section('overview')).toEqual(
      defaultLeadFlowLayout(['overview']).sections[0],
    );
    expect(section('recommendations')).toEqual(
      defaultLeadFlowLayout(['recommendations']).sections[0],
    );
    expect(section('service')).toEqual(
      leadFlowChannelDefaultLayout('service').sections[0],
    );
    // The contract refuses repeated section ids and repeated card ids within a
    // section, sub-blocks included.
    expect(() => parseDashboardLayout(layout)).not.toThrow();
  });

  it('returns a clone so one dashboard cannot mutate the next scope default', () => {
    const first = leadFlowChannelDefaultLayout('service');
    first.sections[0].cards.length = 0;

    expect(
      leadFlowChannelDefaultLayout('service').sections[0].cards,
    ).toHaveLength(18);
  });
});
