import {
  attendanceTextHash,
  resolveAttendanceReview,
} from './agent-attendance-review';

const seal = {
  textHash: attendanceTextHash('Seja breve.'),
  reviewedAt: '2026-12-14T00:00:00.000Z',
  confirmedByUserId: 'u',
};
const agent = (instructions: string) => ({
  behaviorConfig: { attendance: { instructions } },
  metadata: { attendanceReview: seal },
});

describe('attendance review seal', () => {
  it('holds while the saved text is the confirmed one', () => {
    expect(resolveAttendanceReview(agent(' Seja breve.\r\n'))).toEqual({
      textHash: seal.textHash,
      reviewedAt: seal.reviewedAt,
    });
  });

  it('is void after any edit, without instructions or without a seal', () => {
    expect(resolveAttendanceReview(agent('Seja muito breve.'))).toBeNull();
    expect(resolveAttendanceReview(agent(''))).toBeNull();
    expect(resolveAttendanceReview({ metadata: {} })).toBeNull();
  });
});
