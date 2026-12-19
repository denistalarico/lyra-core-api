import { BadRequestException } from '@nestjs/common';
import { LeadFlowAgentService } from './leadflow-agent.service';
import { defaultAttendanceFlow } from '../catalog/attendance-flow.default';

type Internals = {
  validateBehaviorConfig: (
    value: Record<string, unknown>,
    businessMode?: string | null,
  ) => Record<string, unknown>;
  preserveAttendanceFlow: (
    agent: { behaviorConfig: Record<string, unknown> },
    previous: unknown,
    input: unknown,
  ) => void;
};

const service = Object.create(
  LeadFlowAgentService.prototype,
) as unknown as Internals;

const dangling = {
  version: 1,
  entryNodeId: 'greet',
  nodes: [
    { id: 'greet', type: 'greeting', title: 'Abertura', next: 'info' },
    { id: 'info', type: 'inform', title: 'Informar' },
  ],
};

describe('saving the attendance tab', () => {
  it('assumes the introduction on the first reply, as the screen and runtime do', () => {
    expect(service.validateBehaviorConfig({}).introductionPolicy).toBe(
      'first_reply',
    );
    expect(
      service.validateBehaviorConfig({ introductionPolicy: 'never' })
        .introductionPolicy,
    ).toBe('never');
    // The assistant disclosure stays even though the screen no longer shows it.
    expect(service.validateBehaviorConfig({}).aiDisclosure).toBe(
      'Sou um assistente virtual.',
    );
  });

  it('saves a complete flow turned on, and the default flow is one', () => {
    const attendance = {
      mode: 'flow',
      flow: defaultAttendanceFlow('sales', 'local_services'),
    };
    expect(
      service.validateBehaviorConfig({ attendance }, 'local_services'),
    ).toMatchObject({ attendance: { mode: 'flow' } });
  });

  it('refuses a flow that does not end with the switch on (400)', () => {
    expect(() =>
      service.validateBehaviorConfig({
        attendance: { mode: 'flow', flow: dangling },
      }),
    ).toThrow(BadRequestException);
  });

  it('refuses the switch on without a flow', () => {
    expect(() =>
      service.validateBehaviorConfig({ attendance: { mode: 'flow' } }),
    ).toThrow(BadRequestException);
  });

  it('keeps an unfinished flow stored while the switch is off', () => {
    const saved = service.validateBehaviorConfig({
      attendance: { mode: 'text', flow: dangling },
    });
    expect(saved.attendance).toMatchObject({
      mode: 'text',
      flow: { entryNodeId: 'greet' },
    });
  });

  it('keeps the product selection when a screen that does not know it saves', () => {
    const agent = {
      behaviorConfig: { attendance: { version: 2, instructions: 'novo' } },
    };
    service.preserveAttendanceFlow(
      agent,
      { version: 2, offerScope: ['Corte'], instructions: 'antigo' },
      { instructions: 'novo' },
    );
    expect(agent.behaviorConfig.attendance).toMatchObject({
      instructions: 'novo',
      offerScope: ['Corte'],
    });
    // Sending the list (even empty = all) replaces it.
    const replaced = {
      behaviorConfig: { attendance: { version: 2, offerScope: ['Barba'] } },
    };
    service.preserveAttendanceFlow(
      replaced,
      { version: 2, offerScope: ['Corte'] },
      { offerScope: ['Barba'] },
    );
    expect(replaced.behaviorConfig.attendance).toMatchObject({
      offerScope: ['Barba'],
    });
  });
});
