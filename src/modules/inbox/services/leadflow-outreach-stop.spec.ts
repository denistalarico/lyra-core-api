import { resolveLeadFlowOutreachStop } from './leadflow-outreach-stop';

describe('resolveLeadFlowOutreachStop', () => {
  it('keeps going when nothing in the decision ends the pursuit', () => {
    expect(
      resolveLeadFlowOutreachStop({ handoff: false, closeReason: null }),
    ).toBeNull();
    expect(
      resolveLeadFlowOutreachStop({
        handoff: false,
        closeReason: null,
        disposition: false,
      }),
    ).toBeNull();
  });

  it('stops on a disposition that ended the pursuit (§8A.3)', () => {
    expect(
      resolveLeadFlowOutreachStop({
        handoff: false,
        closeReason: null,
        disposition: true,
      }),
    ).toBe('disposition');
  });

  it('a handoff or a proposed close keeps its own source', () => {
    expect(
      resolveLeadFlowOutreachStop({
        handoff: true,
        closeReason: 'lost',
        disposition: true,
      }),
    ).toBe('handoff');
    expect(
      resolveLeadFlowOutreachStop({
        handoff: false,
        closeReason: 'lost',
        disposition: true,
      }),
    ).toBe('close_proposed');
  });
});
