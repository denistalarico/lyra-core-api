import { BadRequestException } from '@nestjs/common';
import { LeadFlowAgentsController } from './leadflow-agents.controller';

describe('LeadFlowAgentsController attendance step catalog', () => {
  const controller = Object.create(
    LeadFlowAgentsController.prototype,
  ) as LeadFlowAgentsController;

  it('serves the catalog for a Business Mode and without one', () => {
    expect(
      controller.getAttendanceStepCatalog('restaurants_food').models.length,
    ).toBeGreaterThan(0);
    const generic = controller.getAttendanceStepCatalog();
    expect(generic.types).toHaveLength(12);
    expect(generic.models).toEqual([]);
  });

  it('says which role has no Instruções/Fluxo switch', () => {
    const flowOnly = (type?: string) =>
      (
        controller.getAttendanceStepCatalog('events_tourism', type) as {
          flowOnly?: boolean;
        }
      ).flowOnly;
    expect(flowOnly('concierge')).toBe(true);
    expect(flowOnly('sales')).toBe(false);
    expect(flowOnly()).toBeUndefined();
  });

  it('starts a concierge of tourism from the lodging model', () => {
    const catalog = controller.getAttendanceStepCatalog(
      'events_tourism',
      'concierge',
    );
    expect(catalog.defaultFlow?.nodes.some((n) => n.id === 'stay_room')).toBe(
      true,
    );
    expect(
      catalog.templates.some(
        (template) =>
          template.templateKey === 'events_tourism.accommodation_type' &&
          template.collects?.[0]?.source === 'offers',
      ),
    ).toBe(true);
  });

  it('refuses a Business Mode that does not exist', () => {
    expect(() => controller.getAttendanceStepCatalog('pizza_mode')).toThrow(
      BadRequestException,
    );
  });
});
