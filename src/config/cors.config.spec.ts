import type { Server } from 'node:http';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import request from 'supertest';
import {
  buildCorsDelegate,
  buildCorsOptions,
  CORS_ALLOWED_HEADERS,
  getAdminWebOrigins,
  getCorsAllowedOrigins,
} from './cors.config';

describe('CORS configuration', () => {
  it('allows the standard idempotency header used by browser mutations', () => {
    expect(
      CORS_ALLOWED_HEADERS.map((header) => header.toLowerCase()),
    ).toContain('idempotency-key');
  });

  it('allows the company context header sent by company-scoped Agency screens', () => {
    expect(
      CORS_ALLOWED_HEADERS.map((header) => header.toLowerCase()),
    ).toContain('x-lyra-company-context-id');
  });

  it('adds configured Admin origins without removing Agency origins', () => {
    const environment = {
      CORS_ORIGINS: 'https://agency.lyra.example',
      ADMIN_WEB_ORIGIN: 'https://admin.lyra.example',
      NODE_ENV: 'production',
    };

    expect(getCorsAllowedOrigins(environment)).toEqual([
      'https://agency.lyra.example',
      'https://admin.lyra.example',
    ]);
    const options = buildCorsOptions(environment);
    expect(options.credentials).toBe(true);

    const callback = jest.fn();
    if (typeof options.origin === 'function') {
      options.origin('https://agency.lyra.example', callback);
    }
    expect(callback).toHaveBeenCalledWith(null, true);
  });

  it('does not create an implicit production Admin origin', () => {
    expect(getAdminWebOrigins({ NODE_ENV: 'production' })).toEqual([]);
  });

  it('defaults the non-production Admin origin to the official port 3004', () => {
    expect(getAdminWebOrigins({ NODE_ENV: 'development' })).toEqual([
      'http://localhost:3004',
    ]);
  });

  it('denies an origin outside the exact allowlist', () => {
    const origin = buildCorsOptions({
      CORS_ORIGINS: 'https://agency.lyra.example',
      ADMIN_WEB_ORIGIN: 'https://admin.lyra.example',
      NODE_ENV: 'production',
    }).origin;
    const callback = jest.fn();

    expect(typeof origin).toBe('function');
    if (typeof origin === 'function') {
      origin('https://attacker.example', callback);
    }

    expect(callback).toHaveBeenCalledWith(null, false);
  });
});

describe('public Webchat CORS', () => {
  let app: INestApplication;

  beforeAll(async () => {
    const moduleRef = await Test.createTestingModule({}).compile();
    app = moduleRef.createNestApplication();
    app.enableCors(
      buildCorsDelegate({
        CORS_ORIGINS: 'https://agency.lyra.example',
        NODE_ENV: 'production',
      }),
    );
    await app.init();
  });
  afterAll(() => app.close());

  const preflight = (path: string) =>
    request(app.getHttpServer() as Server)
      .options(path)
      .set('Origin', 'https://cliente.example')
      .set('Access-Control-Request-Method', 'POST');

  it('answers the preflight of a widget installed on a customer site', async () => {
    const response = await preflight(
      '/api/public/webchat/widgets/key/visitors',
    );

    expect(response.status).toBe(204);
    expect(response.headers['access-control-allow-origin']).toBe(
      'https://cliente.example',
    );
    expect(
      response.headers['access-control-allow-credentials'],
    ).toBeUndefined();
  });

  it('keeps every other route closed to that site', async () => {
    const response = await preflight('/api/crm/opportunities');

    expect(response.headers['access-control-allow-origin']).toBeUndefined();
  });
});
