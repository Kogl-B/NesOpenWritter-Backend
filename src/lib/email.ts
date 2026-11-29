import { env } from './env.js';
import { logger } from './logger.js';
import { createMailSender, emailProvider } from './emailTransport.js';
import { captureError } from './sentry.js';
import { prisma } from './prisma.js';

const sender = createMailSender(env);

export function isEmailConfigured(): boolean {
  return emailProvider(env) !== null;
}

interface SendParams {
  to: string;
  subject: string;
  html: string;
  text: string;
  userId?: string;
}

async function send(params: SendParams): Promise<void> {
  try {
    const { userId: _userId, ...message } = params;
    const result = await sender.send(message);
    logger.info({ provider: result.provider, id: result.id, userId: params.userId }, 'EMAIL_ACCEPTED');
  } catch (error) {
    const context = { code: 'AUTH_EMAIL_DELIVERY_FAILED', provider: sender.provider, userId: params.userId, source: 'email.ts' };
    logger.fatal(context, 'Не удалось отправить служебное письмо');
    captureError(error, context);
    if (params.userId) {
      try {
        const message = `[CRITICAL] AUTH_EMAIL_DELIVERY_FAILED provider=${sender.provider ?? 'none'} user=${params.userId} source=email.ts`;
        const existing = await prisma.appErrorReport.findFirst({ where: {
          userId: params.userId, message, createdAt: { gte: new Date(Date.now() - 60_000) },
        } });
        if (!existing) await prisma.appErrorReport.create({ data: { userId: params.userId, message, page: '/forgot-password' } });
      } catch {
        logger.error({ ...context, code: 'AUTH_EMAIL_FAILURE_REPORT_FAILED' }, 'Не удалось сохранить сообщение о сбое почты');
      }
    }
    throw error;
  }
}

// ---- shared template chrome --------------------------------------------------

const APP_NAME = 'OpenWritter';

function layout(opts: { heading: string; body: string; cta?: { url: string; label: string } }): {
  html: string;
  text: string;
} {
  const cta = opts.cta
    ? `<p style="margin: 32px 0;"><a href="${opts.cta.url}" style="background:#1f2937;color:#fff;text-decoration:none;padding:12px 24px;border-radius:6px;display:inline-block;font-weight:500;">${opts.cta.label}</a></p>`
    : '';
  const html = `<!doctype html>
<html><body style="margin:0;padding:0;background:#f7f7f8;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;color:#111;">
  <div style="max-width:520px;margin:0 auto;padding:40px 24px;">
    <h1 style="font-size:22px;font-weight:600;margin:0 0 16px;">${opts.heading}</h1>
    <div style="font-size:15px;line-height:1.55;">${opts.body}</div>
    ${cta}
    <hr style="border:none;border-top:1px solid #e5e7eb;margin:32px 0 16px;">
    <p style="font-size:12px;color:#6b7280;margin:0;">${APP_NAME} — рабочее пространство для писателей.</p>
  </div>
</body></html>`;
  const text = `${opts.heading}\n\n${opts.body.replace(/<[^>]+>/g, '')}${
    opts.cta ? `\n\n${opts.cta.label}: ${opts.cta.url}` : ''
  }\n\n—\n${APP_NAME}`;
  return { html, text };
}

// ---- public senders ----------------------------------------------------------

export async function sendVerificationEmail(opts: {
  to: string;
  verifyUrl: string;
}): Promise<void> {
  const { html, text } = layout({
    heading: 'Подтвердите email',
    body: 'Чтобы завершить регистрацию в OpenWritter, нажмите кнопку ниже. Ссылка действует 1 час.',
    cta: { url: opts.verifyUrl, label: 'Подтвердить email' },
  });
  await send({ to: opts.to, subject: 'Подтверждение email — OpenWritter', html, text });
}

export async function sendPasswordResetEmail(opts: {
  to: string;
  resetUrl: string;
  userId?: string;
}): Promise<void> {
  const { html, text } = layout({
    heading: 'Сброс пароля',
    body: 'Кто-то запросил сброс пароля для вашего аккаунта. Если это были не вы — просто проигнорируйте это письмо. Ссылка действует 1 час.',
    cta: { url: opts.resetUrl, label: 'Создать новый пароль' },
  });
  await send({ to: opts.to, userId: opts.userId, subject: 'Сброс пароля — OpenWritter', html, text });
}

export async function sendPasswordChangedEmail(opts: { to: string; userId: string }): Promise<void> {
  const { html, text } = layout({
    heading: 'Пароль изменён',
    body: 'Пароль вашего аккаунта OpenWritter изменён. Все предыдущие сессии закрыты. Если это были не вы, сразу запросите восстановление доступа.',
    cta: { url: `${env.FRONTEND_URL}/forgot-password`, label: 'Восстановить доступ' },
  });
  await send({ ...opts, subject: 'Пароль изменён — OpenWritter', html, text });
}

export async function sendTwoFactorEnabledEmail(opts: { to: string }): Promise<void> {
  const { html, text } = layout({
    heading: 'Двухфакторная аутентификация включена',
    body: 'Двухфакторная аутентификация (2FA) только что была включена для вашего аккаунта. Если это были не вы — немедленно смените пароль и отключите 2FA из настроек.',
  });
  await send({
    to: opts.to,
    subject: '2FA включена — OpenWritter',
    html,
    text,
  });
}

export async function sendTwoFactorDisabledEmail(opts: { to: string }): Promise<void> {
  const { html, text } = layout({
    heading: 'Двухфакторная аутентификация выключена',
    body: 'Двухфакторная аутентификация была отключена для вашего аккаунта. Если это были не вы — смените пароль и снова включите 2FA из настроек.',
  });
  await send({
    to: opts.to,
    subject: '2FA выключена — OpenWritter',
    html,
    text,
  });
}

export async function sendBackupCodeUsedEmail(opts: { to: string }): Promise<void> {
  const { html, text } = layout({
    heading: 'Использован резервный код 2FA',
    body: 'Только что был использован резервный код для входа в ваш аккаунт. Если это были не вы — немедленно смените пароль.',
  });
  await send({
    to: opts.to,
    subject: 'Использован резервный код — OpenWritter',
    html,
    text,
  });
}
