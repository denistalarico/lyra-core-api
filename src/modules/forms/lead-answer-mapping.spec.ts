import { mapLeadAnswers } from './lead-answer-mapping';

describe('mapLeadAnswers', () => {
  it('fills the agency fields from the Portuguese questions', () => {
    expect(
      mapLeadAnswers('agency_services', [
        { label: 'Qual seu objetivo principal?', value: 'Gerar mais leads' },
        {
          label: 'Orçamento mensal em anúncios?',
          value: 'R$ 1.001–3.000',
        },
        { label: 'Quando pretende começar?', value: 'Imediato' },
        {
          label: 'Compartilhe seu @Instagram ou site (opcional)',
          value: '@empresa',
        },
      ]),
    ).toEqual({
      businessContext: {
        projectType: 'Gerar mais leads',
        estimatedBudget: 'R$ 1.001–3.000',
        urgency: 'Imediato',
        desiredDeadline: 'Imediato',
        companyWebsite: '@empresa',
      },
      priority: 'urgent',
    });
  });

  it('reads the same facts from English questions', () => {
    const mapped = mapLeadAnswers('agency_services', [
      { label: "What's your main goal?", value: 'More leads' },
      { label: 'Monthly ad budget', value: '$1,000–3,000' },
      { label: 'When do you want to start?', value: 'In 2 weeks' },
    ]);
    expect([mapped.businessContext, mapped.priority]).toEqual([
      {
        projectType: 'More leads',
        estimatedBudget: '$1,000–3,000',
        urgency: 'In 2 weeks',
        desiredDeadline: 'In 2 weeks',
      },
      'high',
    ]);
  });

  it("uses the field of the client's mode", () => {
    expect(
      mapLeadAnswers('clinics_esthetics', [
        { label: 'Qual é o seu objetivo?', value: 'Reduzir manchas' },
        { label: 'Procedimento de interesse', value: 'Peeling' },
        { label: 'Primeira consulta?', value: 'Sim' },
        { label: 'Convênio ou particular?', value: 'Particular' },
      ]).businessContext,
    ).toEqual({
      patientGoal: 'Reduzir manchas',
      procedureInterest: 'Peeling',
      isFirstVisit: 'true',
      coverageType: 'private',
    });
  });

  it('matches the English key of a field and skips what does not fit', () => {
    expect(
      mapLeadAnswers('real_estate', [
        { label: 'Property type', value: 'Apartment' },
        { label: 'Purpose', value: 'something else' },
        { label: 'Favorite color', value: 'Blue' },
      ]).businessContext,
    ).toEqual({ propertyType: 'Apartment' });
  });

  it('keeps "not right now" as low urgency, and ignores an unknown mode', () => {
    expect([
      mapLeadAnswers('agency_services', [
        { label: 'When do you plan to start?', value: 'Not right now' },
      ]).priority,
      mapLeadAnswers('general', [{ label: 'Budget', value: '10' }]),
    ]).toEqual(['low', { businessContext: {}, priority: null }]);
  });
});
