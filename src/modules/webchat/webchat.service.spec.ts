import { WebchatService } from './webchat.service';

describe('WebchatService optional fields', () => {
  const service = Object.create(WebchatService.prototype) as {
    optionalString(value?: string | null): string | null;
  };

  it('accepts the null the widget sends for a page without referrer or UTM', () => {
    expect(service.optionalString(null)).toBeNull();
    expect(service.optionalString(undefined)).toBeNull();
    expect(service.optionalString('  ')).toBeNull();
    expect(service.optionalString(' google ')).toBe('google');
  });
});
