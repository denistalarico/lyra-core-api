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

  it('refuses a Business Mode that does not exist', () => {
    expect(() => controller.getAttendanceStepCatalog('pizza_mode')).toThrow(
      BadRequestException,
    );
  });
});
