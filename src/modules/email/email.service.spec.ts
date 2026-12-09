import { ConfigService } from '@nestjs/config';
import { mkdtemp, readdir, readFile, rm, stat } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import * as nodemailer from 'nodemailer';
import { EmailService } from './email.service';

jest.mock('nodemailer', () => {
  const actual = jest.requireActual<typeof import('nodemailer')>('nodemailer');
  return { ...actual, createTransport: jest.fn(actual.createTransport) };
});

function service(values: Record<string, string | undefined>): EmailService {
  return new EmailService({
    get: (key: string) => values[key],
  } as unknown as ConfigService);
}

describe('EmailService capture mode', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'lyra-mail-'));
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    await rm(directory, { recursive: true, force: true });
  });

  it('writes a private .eml and never touches SMTP', async () => {
    const createTransport = jest.mocked(nodemailer.createTransport);
    const captureDirectory = join(directory, 'mail');
    const mail = service({
      EMAIL_DELIVERY_MODE: 'capture',
      EMAIL_CAPTURE_DIR: captureDirectory,
      NODE_ENV: 'development',
    });
    createTransport.mockClear();

    await mail.sendEmail({
      to: 'novo@example.test',
      subject: 'Convite',
      html: '<a href="http://127.0.0.1:3204/invite?token=abc">link</a>',
      text: 'http://127.0.0.1:3204/invite?token=abc',
      override: {
        smtpHost: 'smtp.real.invalid',
        smtpPort: 587,
        smtpSecure: false,
        smtpUser: 'u',
        smtpPassword: 'p',
        fromEmail: 'real@real.invalid',
      },
    });

    const files = await readdir(captureDirectory);
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/novo@example\.test\.eml$/);
    const file = join(captureDirectory, files[0]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    const content = await readFile(file, 'utf8');
    expect(content).toContain('To: novo@example.test');
    expect(content).toContain('Subject: Convite');
    expect(content).not.toContain('real.invalid');
    // Only the in-memory stream transport used to render; no SMTP transport.
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(createTransport).toHaveBeenCalledWith(
      expect.objectContaining({ streamTransport: true }),
    );
  });

  it('requires an explicit capture directory', async () => {
    const mail = service({
      EMAIL_DELIVERY_MODE: 'capture',
      NODE_ENV: 'development',
    });

    await expect(
      mail.sendEmail({ to: 'a@example.test', subject: 's', html: 'h' }),
    ).rejects.toThrow('EMAIL_CAPTURE_DIR');
  });

  it('refuses to boot in production', () => {
    expect(() =>
      service({
        EMAIL_DELIVERY_MODE: 'capture',
        EMAIL_CAPTURE_DIR: directory,
        NODE_ENV: 'production',
      }),
    ).toThrow('forbidden in production');
  });

  it('keeps disabled mode silent', async () => {
    const mail = service({ EMAIL_DELIVERY_MODE: 'disabled' });

    await expect(
      mail.sendEmail({ to: 'a@example.test', subject: 's', html: 'h' }),
    ).resolves.toBeUndefined();
  });
});
