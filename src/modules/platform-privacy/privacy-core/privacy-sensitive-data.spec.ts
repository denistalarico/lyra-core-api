import {
  SENSITIVE_BUSINESS_MODES,
  sensitiveDataForBusinessMode,
  sensitiveMediaRetentionDays,
} from './privacy-sensitive-data';

describe('privacy-core sensitive data', () => {
  it('marks only the optical mode as health data for now', () => {
    expect(SENSITIVE_BUSINESS_MODES).toEqual(['optical_store']);
    expect(sensitiveDataForBusinessMode('optical_store')).toBe('health');
    expect(sensitiveDataForBusinessMode('clinics_esthetics')).toBeNull();
    expect(sensitiveDataForBusinessMode(null)).toBeNull();
  });

  it('keeps sensitive media 90 days unless a valid 7–365 period is configured', () => {
    expect(sensitiveMediaRetentionDays(undefined)).toBe(90);
    expect(sensitiveMediaRetentionDays('30')).toBe(30);
    expect(sensitiveMediaRetentionDays('7')).toBe(7);
    expect(sensitiveMediaRetentionDays('365')).toBe(365);
    for (const invalid of ['', '0', '6', '366', '45.5', 'abc'])
      expect(sensitiveMediaRetentionDays(invalid)).toBe(90);
  });
});
