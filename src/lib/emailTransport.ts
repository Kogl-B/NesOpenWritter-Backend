import nodemailer, { type Transporter } from 'nodemailer';
import type SMTPTransport from 'nodemailer/lib/smtp-transport/index.js';
import { Resend } from 'resend';

export interface EmailConfig {
  EMAIL_TRANSPORT?: 'auto' | 'smtp' | 'resend';
  EMAIL_FROM: string;
  RESEND_API_KEY?: string;
  SMTP_HOST?: string;
  SMTP_PORT?: number;
  SMTP_SECURE?: 'true' | 'false';
  SMTP_USER?: string;
  SMTP_PASSWORD?: string;
}
export interface EmailMessage { to: string; subject: string; html: string; text: string }
export class EmailDeliveryError extends Error {
  constructor(public readonly code: 'EMAIL_NOT_CONFIGURED' | 'EMAIL_DELIVERY_FAILED') {
    super(code === 'EMAIL_NOT_CONFIGURED' ? 'Почтовый сервис не настроен' : 'Почтовый сервис не принял письмо');
    this.name = 'EmailDeliveryError';
  }
}

export function emailProvider(config: EmailConfig): 'smtp' | 'resend' | null {
  const smtp = Boolean(config.SMTP_HOST && config.SMTP_USER && config.SMTP_PASSWORD);
  const resend = Boolean(config.RESEND_API_KEY?.trim());
  if (config.EMAIL_TRANSPORT === 'smtp') return smtp ? 'smtp' : null;
  if (config.EMAIL_TRANSPORT === 'resend') return resend ? 'resend' : null;
  return smtp ? 'smtp' : resend ? 'resend' : null;
}

/** One configured provider: do not send a second copy via another service on an ambiguous timeout. */
export function createMailSender(config: EmailConfig) {
  const provider = emailProvider(config);
  let smtp: Transporter<SMTPTransport.SentMessageInfo> | undefined;
  let resend: Resend | undefined;
  return {
    provider,
    async send(message: EmailMessage): Promise<{ provider: 'smtp' | 'resend'; id: string }> {
      if (!provider) throw new EmailDeliveryError('EMAIL_NOT_CONFIGURED');
      try {
        if (provider === 'smtp') {
          const port = config.SMTP_PORT ?? 465;
          const secure = config.SMTP_SECURE ? config.SMTP_SECURE === 'true' : port === 465;
          smtp ??= nodemailer.createTransport({
            host: config.SMTP_HOST, port, secure, requireTLS: !secure,
            auth: { user: config.SMTP_USER!, pass: config.SMTP_PASSWORD! },
            tls: { minVersion: 'TLSv1.2' },
            connectionTimeout: 10_000, greetingTimeout: 10_000, socketTimeout: 15_000,
            disableFileAccess: true, disableUrlAccess: true,
          });
          const sent = await smtp.sendMail({ from: config.EMAIL_FROM, ...message });
          if (sent.rejected.length || sent.accepted.length !== 1 || !sent.messageId) {
            throw new EmailDeliveryError('EMAIL_DELIVERY_FAILED');
          }
          return { provider, id: sent.messageId };
        }
        resend ??= new Resend(config.RESEND_API_KEY!);
        const sent = await resend.emails.send({ from: config.EMAIL_FROM, ...message });
        if (sent.error || !sent.data?.id) throw new EmailDeliveryError('EMAIL_DELIVERY_FAILED');
        return { provider, id: sent.data.id };
      } catch {
        // SMTP/HTTP errors may contain credentials, addresses, or the message body.
        throw new EmailDeliveryError('EMAIL_DELIVERY_FAILED');
      }
    },
  };
}
