import nodemailer, { type Transporter } from 'nodemailer'
import { BRAND } from '../brand.js'

/**
 * Sends the sign-in emails (confirm your email, reset your password) through any standard SMTP provider.
 * Settings come only from environment variables: SMTP_HOST, SMTP_PORT, SMTP_USER, SMTP_PASS, SMTP_SECURE, MAIL_FROM.
 */

export interface MailMessage {
  to: string
  subject: string
  text: string
  html: string
}

export type Mailer = (message: MailMessage) => Promise<void>

export class MailConfigError extends Error {}

function env(name: string) {
  return process.env[name]?.trim() ?? ''
}

let transport: Transporter | null = null

const smtpMailer: Mailer = async (message) => {
  const host = env('SMTP_HOST')
  const from = env('MAIL_FROM')
  if (!host || !from) throw new MailConfigError('Email sending is not set up (SMTP_HOST and MAIL_FROM).')
  if (!transport) {
    const port = Number(env('SMTP_PORT') || '587')
    const user = env('SMTP_USER')
    transport = nodemailer.createTransport({
      host,
      port,
      secure: env('SMTP_SECURE') ? env('SMTP_SECURE') === 'true' : port === 465,
      auth: user ? { user, pass: env('SMTP_PASS') } : undefined,
      connectionTimeout: 10_000,
      greetingTimeout: 10_000,
      socketTimeout: 15_000,
    })
  }
  await transport.sendMail({ from, ...message })
}

let mailer: Mailer = smtpMailer

/** Tests only: capture emails instead of sending them. */
export function setMailerForTests(next: Mailer | null) {
  mailer = next ?? smtpMailer
}

export function sendMail(message: MailMessage) {
  return mailer(message)
}

function escapeHtml(value: string) {
  return value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`)
}

function layout(intro: string, button: string, link: string, outro: string) {
  const text = `${intro}\n\n${button}: ${link}\n\n${outro}\n\n${BRAND.name}`
  const html = `<!doctype html><html><body style="font-family:Arial,sans-serif;color:${BRAND.colors.ink};line-height:1.5">
<p>${escapeHtml(intro)}</p>
<p><a href="${escapeHtml(link)}" style="display:inline-block;background:${BRAND.colors.baazex};color:#ffffff;padding:10px 18px;border-radius:6px;text-decoration:none">${escapeHtml(button)}</a></p>
<p style="color:${BRAND.colors.muted};font-size:13px">${escapeHtml(outro)}</p>
<p style="color:${BRAND.colors.muted};font-size:13px">${escapeHtml(BRAND.name)}</p>
</body></html>`
  return { text, html }
}

export function confirmEmail(to: string, link: string): MailMessage {
  return {
    to,
    subject: `Confirm your ${BRAND.name} account`,
    ...layout(
      `Welcome to ${BRAND.name}. Please confirm your email address to finish creating your account.`,
      'Confirm email',
      link,
      'If you did not create this account, you can ignore this email. The link works for 24 hours.',
    ),
  }
}

export function resetEmail(to: string, link: string): MailMessage {
  return {
    to,
    subject: `Reset your ${BRAND.name} password`,
    ...layout(
      'Someone asked to reset the password for this account.',
      'Choose a new password',
      link,
      'If this was not you, ignore this email and your password stays the same. The link works for 1 hour and only once.',
    ),
  }
}
