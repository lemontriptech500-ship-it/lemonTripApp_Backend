import { OAuth2Client } from 'google-auth-library';
import { parsePhoneNumberFromString } from 'libphonenumber-js';
import { env } from './config.js';
const googleClient = new OAuth2Client();
/** Downloads Google's public signing keys once at startup; later verifyIdToken calls use the cached copy. */
export async function warmUpGoogle() {
    try {
        await googleClient.getFederatedSignonCertsAsync();
    }
    catch (error) {
        console.error('Google cert prefetch failed:', error instanceof Error ? error.message : error);
    }
}
export function normalizePhone(phone) {
    const parsed = parsePhoneNumberFromString(phone, env.DEFAULT_PHONE_REGION);
    if (!parsed?.isValid())
        throw new Error('Enter a valid phone number including its country code.');
    return parsed.number;
}
export async function sendSmsOtp(phone, code) {
    if (env.OTP_PROVIDER !== 'twilio' || !env.TWILIO_ACCOUNT_SID || !env.TWILIO_AUTH_TOKEN || !env.OTP_SENDER) {
        throw new Error('OTP_PROVIDER_NOT_CONFIGURED');
    }
    const credentials = Buffer.from(`${env.TWILIO_ACCOUNT_SID}:${env.TWILIO_AUTH_TOKEN}`).toString('base64');
    const body = new URLSearchParams({ To: phone, From: env.OTP_SENDER, Body: `Your LemonTrip verification code is ${code}. It expires in 5 minutes.` });
    const result = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${env.TWILIO_ACCOUNT_SID}/Messages.json`, {
        method: 'POST',
        headers: { Authorization: `Basic ${credentials}`, 'Content-Type': 'application/x-www-form-urlencoded' },
        body,
        signal: AbortSignal.timeout(10_000),
    });
    if (!result.ok)
        throw new Error('OTP_PROVIDER_SEND_FAILED');
}
export function verificationPage() {
    let origin;
    try {
        origin = new URL(env.FRONTEND_URL ?? '');
    }
    catch {
        throw new Error('EMAIL_PROVIDER_NOT_CONFIGURED');
    }
    const local = ['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname);
    const production = process.env.NODE_ENV === 'production';
    const trusted = ['lemontrip.in', 'www.lemontrip.in'].includes(origin.hostname);
    if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/' ||
        (production && (!trusted || origin.port)) ||
        (origin.protocol !== 'https:' && !(local && !production && origin.protocol === 'http:'))) {
        throw new Error('EMAIL_PROVIDER_NOT_CONFIGURED');
    }
    return new URL('/verify-email', origin);
}
export async function sendVerificationEmail(email, token) {
    if (env.EMAIL_PROVIDER !== 'resend' || !env.EMAIL_API_KEY || !env.EMAIL_FROM)
        throw new Error('EMAIL_PROVIDER_NOT_CONFIGURED');
    const link = verificationPage();
    link.hash = token;
    const html = `<div style="font-family:Arial,sans-serif;color:#103d30;max-width:520px;margin:auto;padding:24px">
    <strong>LemonTrip</strong><h2>Confirm your email address</h2>
    <p>Confirm this address for your LemonTrip account. Your link expires in 30 minutes and works once.</p>
    <p><a style="display:inline-block;background:#103d30;color:white;padding:12px 20px;border-radius:8px" href="${link.href}">Verify email</a></p>
    <p>If you didn’t request this, ignore this email.</p></div>`;
    const result = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        signal: AbortSignal.timeout(10000),
        headers: { Authorization: `Bearer ${env.EMAIL_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ from: env.EMAIL_FROM, to: [email], subject: 'Verify your LemonTrip email', html }),
    });
    if (!result.ok)
        throw new Error('EMAIL_PROVIDER_SEND_FAILED');
}
export async function verifyGoogleIdToken(idToken) {
    const audiences = [env.GOOGLE_CLIENT_ID, ...(env.GOOGLE_CLIENT_IDS ?? '').split(',')]
        .filter((value) => Boolean(value?.trim()))
        .map((value) => value.trim());
    if (!audiences.length)
        throw new Error('GOOGLE_PROVIDER_NOT_CONFIGURED');
    const ticket = await Promise.race([
        googleClient.verifyIdToken({ idToken, audience: audiences }),
        new Promise((_, reject) => setTimeout(() => reject(new Error('Invalid token: Google verification timed out')), 10_000)),
    ]);
    const payload = ticket.getPayload();
    if (!payload?.sub || !payload.email || payload.email_verified !== true)
        throw new Error('GOOGLE_IDENTITY_NOT_VERIFIED');
    return {
        providerUserId: payload.sub,
        email: payload.email.trim().toLowerCase(),
        name: payload.name?.trim() || payload.email.split('@')[0],
        firstName: payload.given_name?.trim() || payload.name?.trim().split(/\s+/)[0] || payload.email.split('@')[0],
        lastName: payload.family_name?.trim() || null,
    };
}
