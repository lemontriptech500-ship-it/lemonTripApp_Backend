import assert from 'node:assert/strict';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { after, before, test } from 'node:test';
import jwt from 'jsonwebtoken';
import { PGlite } from '@electric-sql/pglite';
import nock from 'nock';
import { app } from './app.js';
import { createAccessToken, hashOpaqueToken, hashPassword, verifyPassword } from './auth.js';
import { normalizePhone, verificationPage } from './authProviders.js';
import { env } from './config.js';
import { pool } from './db.js';
import { readFile } from 'node:fs/promises';

let server: ReturnType<typeof app.listen>;
let baseUrl = '';
let database: PGlite;
let verificationToken = '';
const verificationEmails: string[] = [];
let resetToken = '';
let sentOtp = '';
let originalFetch: typeof fetch;
const realPool = pool as unknown as { query: (...args: any[]) => unknown; connect: () => unknown };
let originalPoolQuery: (...args: any[]) => unknown;
let originalPoolConnect: () => unknown;
const googleKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const googleCertificate = googleKeys.publicKey.export({ type: 'spki', format: 'pem' }).toString();

function signedGoogleToken(subject: string, email: string) {
  return jwt.sign({
    sub: subject,
    email,
    email_verified: true,
    name: 'Google Traveler',
    given_name: 'Google',
    family_name: 'Traveler',
  }, googleKeys.privateKey, {
    algorithm: 'RS256',
    keyid: 'lemontrip-test-key',
    audience: 'test-google-client',
    issuer: 'https://accounts.google.com',
    expiresIn: '5m',
  });
}

before(async () => {
  database = new PGlite();
  await database.exec(`CREATE TABLE users (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    name text NOT NULL,
    email text NOT NULL UNIQUE,
    phone text,
    password_hash text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`);
  const migration = await readFile(new URL('../migrations/002_shared_auth.sql', import.meta.url), 'utf8');
  const userPlatformMigration = await readFile(new URL('../migrations/005_user_platform.sql', import.meta.url), 'utf8');
  await database.exec('BEGIN');
  await database.exec(migration);
  await database.exec('COMMIT');
  await database.exec(userPlatformMigration);
  await database.exec(`
    CREATE TABLE blog_posts (
      id varchar PRIMARY KEY, category varchar NOT NULL, title varchar NOT NULL,
      excerpt text NOT NULL, content text NOT NULL, image_url text,
      published_at date, read_time varchar, created_at timestamptz NOT NULL DEFAULT now(),
      publication_status varchar NOT NULL DEFAULT 'published'
    );
    CREATE TABLE travel_packages (
      id varchar PRIMARY KEY, destination varchar NOT NULL, duration varchar NOT NULL,
      description text NOT NULL, starting_price varchar NOT NULL, highlights text[],
      image_url text, created_at timestamptz NOT NULL DEFAULT now(), price_amount numeric,
      currency char(3), category varchar,
      short_description text, location text, best_for text, itinerary jsonb DEFAULT '[]',
      inclusions text[], exclusions text[], accommodation_details text, meal_plan text,
      transport_details text, notes text[], gallery text[], available_dates date[],
      cancellation_policy text, terms_and_conditions text
    );
    CREATE TABLE visa_services (
      id text PRIMARY KEY, country text NOT NULL, visa_type text NOT NULL,
      processing_time text, starting_from text, image_url text, documents text[]
    );
    INSERT INTO blog_posts (id, category, title, excerpt, content, image_url, published_at, read_time)
    VALUES ('db-blog', 'Guide', 'Database blog', 'DB excerpt', E'First paragraph.\\n\\nSecond paragraph.', 'https://example.com/blog.jpg', '2026-09-17', '4 min read');
    INSERT INTO blog_posts (id, category, title, excerpt, content, image_url, published_at, read_time, publication_status)
    VALUES ('db-draft', 'Guide', 'Draft blog', 'Draft excerpt', 'Draft content', NULL, '2026-09-18', '1 min read', 'draft');
    INSERT INTO travel_packages (id, destination, duration, description, starting_price, highlights, image_url, category)
    VALUES ('db-package', 'DB Journey', '3 Days', 'DB package description', 'From INR 12,000', ARRAY['Highlight A', 'Highlight B'], 'https://example.com/package.jpg', 'international');
    INSERT INTO visa_services (id, country, visa_type, processing_time, starting_from, image_url, documents)
    VALUES ('db-visa', 'DB Country', 'Tourist Visa', '5 days', 'From INR 2,000', 'https://example.com/visa.jpg', ARRAY['Passport', 'Photo']);
  `);

  // Match the shared production auth schema, including Google account columns.
  for (const file of ['006_shared_website_catalog_auth.sql', '010_google_account_sync.sql', '011_password_reset.sql', '012_password_reset_compatibility.sql', '013_app_password_reset_tokens.sql']) {
    await database.exec(await readFile(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
  }

  originalPoolQuery = realPool.query;
  originalPoolConnect = realPool.connect;
  const run = async (text: string, values?: unknown[]) => {
    const result = await database.query(text, values);
    return { ...result, rowCount: result.rows.length || (result.affectedRows ?? 0) };
  };
  realPool.query = run;
  realPool.connect = async () => ({ query: run, release: () => undefined });

  Object.assign(env, {
    FRONTEND_URL: 'https://example.test', EMAIL_PROVIDER: 'resend', EMAIL_API_KEY: 'test-email-key', EMAIL_FROM: 'LemonTrip <test@example.com>',
    OTP_PROVIDER: 'twilio', TWILIO_ACCOUNT_SID: 'ACtest', TWILIO_AUTH_TOKEN: 'test-twilio-token', OTP_SENDER: '+14155550100',
    GOOGLE_CLIENT_ID: 'test-google-client', GOOGLE_CLIENT_IDS: '',
  });
  originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.startsWith('https://api.resend.com/emails')) {
      const body = JSON.parse(String(init?.body)) as { html: string; subject: string };
      const match = body.html.match(/verify-email#([^&"]+)/);
      if (match) {
        verificationToken = decodeURIComponent(match[1]);
        assert.equal(body.subject, 'Verify your LemonTrip email');
        assert.ok(body.html.includes(`href="https://example.test/verify-email#${verificationToken}"`));
        assert.ok(body.html.includes('30 minutes') && body.html.includes('background:#103d30'));
        verificationEmails.push(body.html.replace(verificationToken, '[secret]'));
      }
      const resetLink = body.html.match(/href="([^"]*\/app\/reset-password[^\"]*)"/);
      if (resetLink) resetToken = new URL(resetLink[1].replace(/&amp;/g, '&')).searchParams.get('token') ?? '';
      return new Response('{}', { status: 200 });
    }
    if (url.includes('/Messages.json')) {
      const body = new URLSearchParams(String(init?.body));
      const match = body.get('Body')?.match(/is (\d{6})\./);
      sentOtp = match?.[1] ?? '';
      return new Response('{}', { status: 201 });
    }
    return originalFetch(input, init);
  };

  server = app.listen(0);
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const address = server.address();
  assert(address && typeof address !== 'string');
  baseUrl = `http://127.0.0.1:${address.port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  globalThis.fetch = originalFetch;
  realPool.query = originalPoolQuery;
  realPool.connect = originalPoolConnect;
  await database.close();
});

test('platform-bound access tokens distinguish app and website sessions', () => {
  const appToken = createAccessToken('user-id', 'app-session', 'app');
  const webToken = createAccessToken('user-id', 'website-session', 'website');
  const appClaims = jwt.verify(appToken, env.JWT_SECRET) as jwt.JwtPayload;
  const webClaims = jwt.verify(webToken, env.JWT_SECRET) as jwt.JwtPayload;

  assert.equal(appClaims.platform, 'app');
  assert.equal(webClaims.platform, 'website');
  assert.equal(appClaims.sub, webClaims.sub);
  assert.equal(Number(appClaims.exp) - Number(appClaims.iat), 900);
});

test('mobile authentication accepts a website legacy id claim for the same UUID user', async () => {
  const id = '00000000-0000-4000-8000-000000000099';
  await database.query(
    "INSERT INTO users (id, name, first_name, email, password_hash, email_verified, account_status) VALUES ($1, 'Shared User', 'Shared', 'shared-claim@example.com', 'hash', true, 'active')",
    [id],
  );
  const websiteStyleToken = jwt.sign({ id, email: 'shared-claim@example.com' }, env.JWT_SECRET, { expiresIn: '7d' });
  const response = await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${websiteStyleToken}` } });
  assert.equal(response.status, 200);
  const result = await response.json() as { user: { id: string } };
  assert.equal(result.user.id, id);
});

test('content API maps blogs, packages, and visas from their dedicated tables', async () => {
  const [blogsResponse, packagesResponse, visasResponse] = await Promise.all(
    ['blog', 'package', 'visa'].map((type) => fetch(`${baseUrl}/api/content/${type}`)),
  );
  assert.equal(blogsResponse.status, 200);
  assert.equal(packagesResponse.status, 200);
  assert.equal(visasResponse.status, 200);

  const blogs = await blogsResponse.json() as { items: Array<{ id: string; title: string; content: string[] }> };
  const packages = await packagesResponse.json() as { items: Array<{ id: string; title: string; price: string; rating?: string }> };
  const visas = await visasResponse.json() as { items: Array<{ code: string; name: string; documents: string[] }> };
  assert.deepEqual(blogs.items[0], {
    id: 'db-blog', category: 'Guide', title: 'Database blog', excerpt: 'DB excerpt',
    image: 'https://example.com/blog.jpg', readingTime: '4 min read', date: 'Sep 17, 2026',
    content: ['First paragraph.', 'Second paragraph.'],
  });
  assert.deepEqual(blogs.items.map((post) => post.id), ['db-blog']);
  assert.equal(packages.items[0].title, 'DB Journey');
  assert.equal(packages.items[0].price, 'INR 12,000');
  assert.equal(packages.items[0].rating, undefined);
  assert.deepEqual(visas.items[0], {
    id: 'db-visa', code: 'db-visa', name: 'DB Country', image: 'https://example.com/visa.jpg',
    visaType: 'Tourist Visa', processing: '5 days', fee: 'INR 2,000', documents: ['Passport', 'Photo'],
  });
});

test('public mobile blog content rejects direct draft-id and slug paths', async () => {
  const draftId = await fetch(`${baseUrl}/api/content/blog/db-draft`);
  const draftSlug = await fetch(`${baseUrl}/api/content/blog/draft-blog-post`);
  assert.equal(draftId.status, 404);
  assert.equal(draftSlug.status, 404);
});

test('public mobile blog endpoint reports an unavailable publication schema clearly', async () => {
  await database.exec('ALTER TABLE blog_posts DROP COLUMN publication_status');
  const response = await fetch(`${baseUrl}/api/content/blog`);
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), {
    error: 'Blog publication schema is unavailable. Apply the reviewed blog publication migration before serving public blog content.',
  });
});

test('refresh tokens are represented by one-way hashes', () => {
  const token = 'opaque-random-refresh-token';
  assert.notEqual(hashOpaqueToken(token), token);
  assert.equal(hashOpaqueToken(token), hashOpaqueToken(token));
  assert.notEqual(hashOpaqueToken(token), hashOpaqueToken(`${token}-different`));
});

test('passwords are verified only against their password hash', async () => {
  const hash = await hashPassword('a-long-test-password');
  assert.notEqual(hash, 'a-long-test-password');
  assert.equal(await verifyPassword('a-long-test-password', hash), true);
  assert.equal(await verifyPassword('incorrect-password', hash), false);
});

test('phone numbers normalize to E.164 and invalid numbers are rejected', () => {
  assert.equal(normalizePhone('+14155552671'), '+14155552671');
  assert.throws(() => normalizePhone('not-a-phone'));
});

test('authentication endpoints reject unsupported platform values', async () => {
  const cases = [
    ['/api/auth/signup', { firstName: 'Test', email: 'test@example.com', password: 'long-password', platform: 'desktop' }],
    ['/api/auth/login', { email: 'test@example.com', password: 'long-password', platform: 'desktop' }],
    ['/api/auth/otp/send', { phone: '+14155552671', purpose: 'login', platform: 'desktop' }],
    ['/api/auth/otp/verify', { phone: '+14155552671', code: '123456', purpose: 'login', platform: 'desktop' }],
    ['/api/auth/google', { idToken: 'a-valid-length-placeholder-token', platform: 'desktop' }],
  ] as const;

  for (const [path, body] of cases) {
    const response = await fetch(`${baseUrl}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 400, `${path} should reject invalid platform`);
  }
});

test('email signup stays pending until its single-use verification link is redeemed', async () => {
  const signup = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'Mira', lastName: 'Sen', email: 'Mira@example.com', password: 'test-password-123', platform: 'website' }),
  });
  assert.equal(signup.status, 202);
  assert.equal((await signup.json() as { verificationRequired: boolean }).verificationRequired, true);
  assert.ok(verificationToken);
  const signupPlatform = await database.query<{ platform: string }>('SELECT platform FROM users WHERE email = $1', ['mira@example.com']);
  assert.equal(signupPlatform.rows[0].platform, 'website');

  const blockedLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'mira@example.com', password: 'test-password-123', platform: 'website' }),
  });
  assert.equal(blockedLogin.status, 403);

  const endpoint = `${baseUrl}/api/auth/email/verify`;
  const legacy = await fetch(endpoint + '?token=' + encodeURIComponent(verificationToken));
  assert.equal(legacy.status, 200);
  assert.match(legacy.headers.get('content-type') ?? '', /text\/html/);
  assert.equal(legacy.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(legacy.headers.get('cache-control'), 'no-store');
  const html = await legacy.text();
  assert.ok(!html.includes(verificationToken));
  const script = html.match(/<script nonce="[^"]+">([\s\S]*?)<\/script>/)?.[1];
  assert.ok(script);
  let target = '';
  new Function('location', 'history', script)(
    { search: '?token=' + verificationToken, pathname: '/api/auth/email/verify', replace: (to: string) => { target = to; } },
    { replaceState: () => {} },
  );
  assert.ok(target === 'https://example.test/verify-email#' + verificationToken);
  const post = (path: string, token?: string) => fetch(path, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }),
  });
  assert.equal((await post(endpoint + '?token=' + verificationToken)).status, 400);
  const snapshot = () => database.query<{
    id: string; account_status: string; email_verified: boolean; phone_verified: boolean; consumed_at: Date | null;
  }>(
    'SELECT u.id, u.account_status, u.email_verified, u.phone_verified, v.consumed_at FROM users u JOIN email_verifications v ON u.id=v.user_id WHERE v.token_hash=$1',
    [hashOpaqueToken(verificationToken)],
  );
  const before = (await snapshot()).rows[0];
  assert.equal(before.account_status, 'pending');
  assert.equal(before.email_verified, false);
  assert.equal(before.consumed_at, null);
  await database.query("UPDATE users SET account_status='disabled' WHERE id=$1", [before.id]);
  assert.equal((await post(endpoint, verificationToken)).status, 400);
  assert.equal((await snapshot()).rows[0].consumed_at, null);
  await database.query("UPDATE users SET account_status='pending' WHERE id=$1", [before.id]);
  const verified = await post(endpoint, verificationToken);
  assert.equal(verified.status, 200);
  const verifiedPayload = await verified.json() as { user: Record<string, unknown> };
  assert.equal(verifiedPayload.user.emailVerified, true);
  assert.equal('password_hash' in verifiedPayload.user, false);
  const after = (await snapshot()).rows[0];
  assert.equal(after.id, before.id);
  assert.equal(after.phone_verified, before.phone_verified);
  assert.equal(after.account_status, 'active');
  assert.ok(after.consumed_at);
  assert.equal((await post(endpoint, verificationToken)).status, 400);

  const duplicateSignup = await fetch(`${baseUrl}/api/auth/signup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ firstName: 'Mira', email: 'mira@example.com', password: 'another-test-password', platform: 'website' }),
  });
  assert.equal(duplicateSignup.status, 202);

  const websiteLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'mira@example.com', password: 'test-password-123', platform: 'website' }),
  });
  assert.equal(websiteLogin.status, 200);
  const websitePlatform = await database.query<{ platform: string }>('SELECT platform FROM users WHERE email = $1', ['mira@example.com']);
  assert.equal(websitePlatform.rows[0].platform, 'website');
  const appLogin = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'mira@example.com', password: 'test-password-123', platform: 'app' }),
  });
  assert.equal(appLogin.status, 200);
  const webSession = await websiteLogin.json() as { user: { id: string }; platform: string; accessToken: string; refreshToken?: string };
  let appSession = await appLogin.json() as { user: { id: string }; platform: string; accessToken: string; refreshToken: string };
  assert.equal(webSession.user.id, appSession.user.id);
  assert.equal(webSession.platform, 'website');
  assert.equal(appSession.platform, 'app');
  const appPlatform = await database.query<{ platform: string }>('SELECT platform FROM users WHERE email = $1', ['mira@example.com']);
  assert.equal(appPlatform.rows[0].platform, 'app');
  assert.equal(webSession.refreshToken, undefined);
  const browserCookie = websiteLogin.headers.get('set-cookie')?.match(/lemontrip_refresh=([^;]+)/)?.[1];
  assert.ok(browserCookie);

  const refresh = await fetch(`${baseUrl}/api/auth/refresh`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8081', Cookie: `lemontrip_refresh=${browserCookie}` },
    body: JSON.stringify({ platform: 'website' }),
  });
  assert.equal(refresh.status, 200);
  const rotated = await refresh.json() as { accessToken: string; refreshToken?: string };
  assert.equal(rotated.refreshToken, undefined);
  const rotatedCookie = refresh.headers.get('set-cookie')?.match(/lemontrip_refresh=([^;]+)/)?.[1];
  assert.ok(rotatedCookie);
  const rejectedOrigin = await fetch(`${baseUrl}/api/auth/refresh`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://untrusted.example', Cookie: `lemontrip_refresh=${rotatedCookie}` },
    body: JSON.stringify({ platform: 'website' }),
  });
  assert.equal(rejectedOrigin.status, 403);
  const appRefresh = await fetch(`${baseUrl}/api/auth/refresh`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refreshToken: appSession.refreshToken, platform: 'app' }),
  });
  assert.equal(appRefresh.status, 200);
  const appRotated = await appRefresh.json() as { accessToken: string; refreshToken: string };
  assert.notEqual(appRotated.refreshToken, appSession.refreshToken);
  appSession = { ...appSession, accessToken: appRotated.accessToken, refreshToken: appRotated.refreshToken };
  assert.equal((await fetch(`${baseUrl}/api/auth/refresh`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://localhost:8081', Cookie: `lemontrip_refresh=${browserCookie}` },
    body: JSON.stringify({ platform: 'website' }),
  })).status, 401);

  const loggedOut = await fetch(`${baseUrl}/api/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${rotated.accessToken}` } });
  assert.equal(loggedOut.status, 204);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${rotated.accessToken}` } })).status, 401);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${appSession.accessToken}` } })).status, 200);
  const logoutAll = await fetch(`${baseUrl}/api/auth/logout-all`, { method: 'POST', headers: { Authorization: `Bearer ${appSession.accessToken}` } });
  assert.equal(logoutAll.status, 200);
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${appSession.accessToken}` } })).status, 401);
});

test('phone signup creates no account until OTP verification and returns no OTP', async () => {
  const phone = '+14155552672';
  const sent = await fetch(`${baseUrl}/api/auth/otp/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, purpose: 'signup', name: 'Dev Patel', platform: 'app' }),
  });
  assert.equal(sent.status, 202);
  const responseBody = await sent.text();
  assert.ok(sentOtp);
  assert.equal(responseBody.includes(sentOtp), false);
  const beforeVerify = await database.query('SELECT id FROM users WHERE phone = $1', [phone]);
  assert.equal(beforeVerify.rowCount, 0);

  const wrong = await fetch(`${baseUrl}/api/auth/otp/verify`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, code: '000000', purpose: 'signup', platform: 'app' }),
  });
  assert.equal(wrong.status, 400);
  const verified = await fetch(`${baseUrl}/api/auth/otp/verify`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, code: sentOtp, purpose: 'signup', platform: 'app' }),
  });
  assert.equal(verified.status, 200);
  const session = await verified.json() as { user: { id: string; phoneVerified: boolean; email: string | null }; accessToken: string };
  assert.equal(session.user.phoneVerified, true);
  assert.equal(session.user.email, null);
  const signupPlatform = await database.query<{ platform: string }>('SELECT platform FROM users WHERE phone = $1', [phone]);
  assert.equal(signupPlatform.rows[0].platform, 'app');
  assert.equal((await fetch(`${baseUrl}/api/auth/me`, { headers: { Authorization: `Bearer ${session.accessToken}` } })).status, 200);
});

test('incorrect and expired OTPs are rejected and attempts are capped', async () => {
  const phone = '+14155552673';
  const otpPurpose = 'phone_login';
  const codeHash = createHmac('sha256', env.JWT_REFRESH_SECRET ?? env.JWT_SECRET).update(`${phone}:${otpPurpose}:123456`).digest('hex');
  await database.query("INSERT INTO otp_verifications (phone, purpose, platform, code_hash, expires_at) VALUES ($1, $2, 'app', $3, now() + interval '5 minutes')", [phone, otpPurpose, codeHash]);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await fetch(`${baseUrl}/api/auth/otp/verify`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone, code: '000000', purpose: 'login', platform: 'app' }),
    });
    assert.equal(response.status, 400);
  }
  const capped = await fetch(`${baseUrl}/api/auth/otp/verify`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, code: '000000', purpose: 'login', platform: 'app' }),
  });
  assert.equal(capped.status, 429);

  const expiredPhone = '+14155552674';
  const expiredHash = createHmac('sha256', env.JWT_REFRESH_SECRET ?? env.JWT_SECRET).update(`${expiredPhone}:${otpPurpose}:123456`).digest('hex');
  await database.query("INSERT INTO otp_verifications (phone, purpose, platform, code_hash, expires_at) VALUES ($1, $2, 'website', $3, now() - interval '1 second')", [expiredPhone, otpPurpose, expiredHash]);
  const expired = await fetch(`${baseUrl}/api/auth/otp/verify`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: expiredPhone, code: '123456', purpose: 'login', platform: 'website' }),
  });
  assert.equal(expired.status, 400);
  assert.match((await expired.json() as { error: string }).error, /expired/i);
});

test('expired email verification tokens cannot activate accounts', async () => {
  const user = await database.query<{ id: string }>(
    "INSERT INTO users (name, first_name, email, password_hash, account_status) VALUES ('Expired User', 'Expired', 'expired@example.com', 'hash', 'pending') RETURNING id",
  );
  const tokenHash = hashOpaqueToken('e'.repeat(43));
  await database.query("INSERT INTO email_verifications (user_id, platform, token_hash, expires_at) VALUES ($1, 'website', $2, now() - interval '1 second')", [user.rows[0].id, tokenHash]);
  const response = await fetch(`${baseUrl}/api/auth/email/verify`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token: 'e'.repeat(43) }),
  });
  assert.equal(response.status, 400);
  const row = await database.query<{ account_status: string; email_verified: boolean }>('SELECT account_status, email_verified FROM users WHERE id = $1', [user.rows[0].id]);
  assert.deepEqual(row.rows[0], { account_status: 'pending', email_verified: false });
});

test('OTP resend cap is enforced and normalized duplicate phones are not re-registered', async () => {
  const phone = '+14155552675';
  for (let index = 0; index < 3; index += 1) {
    await database.query("INSERT INTO otp_verifications (phone, purpose, platform, code_hash, expires_at) VALUES ($1, 'phone_signup', 'website', $2, now() + interval '5 minutes')", [phone, `hash-${index}`]);
  }
  const capped = await fetch(`${baseUrl}/api/auth/otp/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone, purpose: 'signup', name: 'Resend Test', platform: 'website' }),
  });
  assert.equal(capped.status, 429);

  const duplicate = await fetch(`${baseUrl}/api/auth/otp/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '+1 (415) 555-2672', purpose: 'signup', name: 'Duplicate', platform: 'app' }),
  });
  assert.equal(duplicate.status, 202);
});

test('Google login with mode=login never creates an account; signup creates it with platform=app', async () => {
  nock('https://www.googleapis.com')
    .get('/oauth2/v1/certs')
    .reply(200, { 'lemontrip-test-key': googleCertificate }, { 'Cache-Control': 'public, max-age=3600' });

  const token = signedGoogleToken('google-subject-login-only', 'login-only@example.com');
  const denied = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token, platform: 'app', mode: 'login' }),
  });
  assert.equal(denied.status, 404);
  assert.equal(((await denied.json()) as { code: string }).code, 'GOOGLE_ACCOUNT_NOT_FOUND');
  const none = await database.query<{ count: number }>('SELECT count(*)::int AS count FROM users WHERE email = $1', ['login-only@example.com']);
  assert.equal(none.rows[0].count, 0);

  const created = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token, platform: 'app', mode: 'signup' }),
  });
  assert.equal(created.status, 200);
  const row = await database.query<{ platform: string }>('SELECT platform FROM users WHERE email = $1', ['login-only@example.com']);
  assert.equal(row.rows[0].platform, 'app');

  const allowed = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token, platform: 'app', mode: 'login' }),
  });
  assert.equal(allowed.status, 200);
  await database.query("UPDATE users SET account_status='disabled' WHERE email=$1", ['login-only@example.com']);
  const blocked = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: token, platform: 'app', mode: 'login' }),
  });
  assert.equal(blocked.status, 403);
  assert.equal((await blocked.json() as { code: string }).code, 'ACCOUNT_DISABLED');
});

test('Google signup and repeat login share one user without linking password accounts by email', async () => {
  nock('https://www.googleapis.com')
    .get('/oauth2/v1/certs')
    .reply(200, { 'lemontrip-test-key': googleCertificate }, { 'Cache-Control': 'public, max-age=3600' });

  const googleToken = signedGoogleToken('google-subject-1', 'google@example.com');
  const googleSignup = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: googleToken, platform: 'app' }),
  });
  assert.equal(googleSignup.status, 200);
  const firstSession = await googleSignup.json() as { user: { id: string; emailVerified: boolean }; accessToken: string };
  assert.equal(firstSession.user.emailVerified, true);

  const googleLogin = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: googleToken, platform: 'website', mode: 'login' }),
  });
  assert.equal(googleLogin.status, 200);
  const secondSession = await googleLogin.json() as { user: { id: string }; platform: string };
  assert.equal(secondSession.user.id, firstSession.user.id);
  assert.equal(secondSession.platform, 'website');
  const googlePlatform = await database.query<{ platform: string }>('SELECT platform FROM users WHERE email = $1', ['google@example.com']);
  assert.equal(googlePlatform.rows[0].platform, 'website');

  const existing = await database.query<{ id: string }>(
    "INSERT INTO users (name, first_name, email, password_hash, email_verified, account_status) VALUES ('Existing Person', 'Existing', 'existing-google@example.com', 'hash', true, 'active') RETURNING id",
  );
  const existingToken = signedGoogleToken('google-subject-2', 'existing-google@example.com');
  const linked = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: existingToken, platform: 'website' }),
  });
  assert.equal(linked.status, 409);
  assert.equal((await linked.json() as { code: string }).code, 'ACCOUNT_EXISTS');
  const passwordAccountLogin = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: existingToken, platform: 'app', mode: 'login' }),
  });
  assert.equal(passwordAccountLogin.status, 404);
  const existingLinks = await database.query<{ count: number }>('SELECT count(*)::int AS count FROM oauth_accounts WHERE user_id = $1', [existing.rows[0].id]);
  assert.equal(existingLinks.rows[0].count, 0);
  const accounts = await database.query<{ count: number }>('SELECT count(*)::int AS count FROM users WHERE email = $1', ['existing-google@example.com']);
  assert.equal(accounts.rows[0].count, 1);

  const unverified = await database.query<{ id: string }>(
    "INSERT INTO users (name, first_name, email, password_hash, account_status) VALUES ('Unverified Person', 'Unverified', 'unverified-google@example.com', 'hash', 'active') RETURNING id",
  );
  const unverifiedToken = signedGoogleToken('google-subject-3', 'unverified-google@example.com');
  const linkedUnverified = await fetch(`${baseUrl}/api/auth/google`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ idToken: unverifiedToken, platform: 'app' }),
  });
  assert.equal(linkedUnverified.status, 409);
  const verifiedUser = await database.query<{ email_verified: boolean }>('SELECT email_verified FROM users WHERE id = $1', [unverified.rows[0].id]);
  assert.equal(verifiedUser.rows[0].email_verified, false);
  const links = await database.query<{ count: number }>("SELECT count(*)::int AS count FROM oauth_accounts WHERE user_id = $1", [unverified.rows[0].id]);
  assert.equal(links.rows[0].count, 0);
});

test('app email signup, verification, login and password reset work together', async () => {
  async function post(path: string, body: Record<string, unknown>) {
    const response = await fetch(`${baseUrl}/api/auth/${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...body, platform: 'app' }),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  }
  const email = 'app-reset-journey@example.com';
  const oldPassword = 'OriginalPassword9';
  const newPassword = 'UpdatedPassword10';
  verificationToken = '';
  resetToken = '';
  assert.equal((await post('signup', { name: 'App Reset Traveler', email, password: oldPassword })).status, 202);
  assert.ok(verificationToken);
  const signupTemplate = verificationEmails.at(-1);
  const initial = verificationToken;
  assert.equal((await post('signup', { name: 'Duplicate', email, password: newPassword })).status, 202);
  assert.equal((await post('email/send', { email, password: oldPassword })).status, 429);
  await database.query("UPDATE email_verifications SET created_at=now()-interval '2 minutes' WHERE token_hash=$1", [hashOpaqueToken(initial)]);
  assert.equal((await post('email/send', { email, password: newPassword })).status, 200);
  assert.ok(verificationToken === initial);
  assert.equal((await post('email/send', { email, password: oldPassword })).status, 200);
  assert.ok(verificationToken !== initial);
  assert.equal(verificationEmails.at(-1), signupTemplate);
  assert.equal((await post('email/verify', { token: initial })).status, 400);
  assert.equal((await post('login', { email, password: oldPassword })).status, 403);
  assert.equal((await post('email/verify', { token: verificationToken })).status, 200);
  const login = await post('login', { email, password: oldPassword });
  assert.equal(login.status, 200);
  assert.ok(login.body.refreshToken);
  assert.equal(login.body.platform, 'app');
  assert.equal((await post('forgot-password', { email })).status, 200);
  assert.ok(resetToken);
  assert.equal((await post('reset-password', { token: resetToken, newPassword })).status, 200);
  assert.equal((await post('refresh', { refreshToken: login.body.refreshToken })).status, 401);
  assert.equal((await post('login', { email, password: oldPassword })).status, 401);
  const updatedLogin = await post('login', { email, password: newPassword });
  assert.equal(updatedLogin.status, 200);
  assert.equal(updatedLogin.body.user.id, login.body.user.id);
  assert.equal((await post('reset-password', { token: resetToken, newPassword: oldPassword })).status, 400);
});


test('account changes gate legacy and session tokens, password login and refresh but allow logout', async () => {
  const email = 'status@example.test';
  const password = 'test-only-password';
  const { rows: [user] } = await database.query<{ id: string }>(
    "INSERT INTO users(name,first_name,email,password_hash,account_status) VALUES ('Status','Status',$1,$2,'active') RETURNING id",
    [email, await hashPassword(password)],
  );
  const post = (route: string, data: object, token = '') => fetch(baseUrl + '/api/auth/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: token && `Bearer ${token}` },
    body: JSON.stringify({ platform: 'app', ...data }),
  });
  const me = (token: string) => fetch(baseUrl + '/api/auth/me', { headers: { Authorization: `Bearer ${token}` } });
  const legacy = jwt.sign({ id: user.id }, env.JWT_SECRET, { expiresIn: '1h' });
  const login = await post('login', { email, password });
  assert.equal(login.status, 200);
  const session = await login.json() as { accessToken: string; refreshToken: string };
  assert.equal((await me(session.accessToken)).status, 200);
  for (const status of ['pending', 'disabled']) {
    await database.query('UPDATE users SET account_status=$1 WHERE id=$2', [status, user.id]);
    const refresh = await post('refresh', { refreshToken: session.refreshToken });
    assert.equal(refresh.status, 401);
    assert.equal((await refresh.json() as { code: string }).code, 'ACCOUNT_' + status.toUpperCase());
    for (const response of [await me(legacy), await me(session.accessToken)]) {
      assert.equal(response.status, 403);
      assert.equal((await response.json() as { code: string }).code, 'ACCOUNT_' + status.toUpperCase());
    }
    const denied = await post('login', { email, password });
    assert.equal(denied.status, 403);
    assert.equal((await denied.json() as { code: string }).code, status === 'pending' ? 'EMAIL_NOT_VERIFIED' : 'ACCOUNT_DISABLED');
  }
  assert.equal((await post('logout', {}, session.accessToken)).status, 204);
  assert.equal((await me(session.accessToken)).status, 401);
  await database.query('DELETE FROM users WHERE id=$1', [user.id]);
  assert.equal((await me(legacy)).status, 401);
});

test('verification links allow local development and restrict production to the website', () => {
  const original = process.env.NODE_ENV;
  const origin = env.FRONTEND_URL;
  try {
    process.env.NODE_ENV = 'development';
    env.FRONTEND_URL = 'http://localhost:3000';
    assert.equal(verificationPage().href, 'http://localhost:3000/verify-email');
    process.env.NODE_ENV = 'production';
    for (const invalid of ['http://localhost:3000', 'https://localhost', 'https://example.test', 'http://lemontrip.in', 'https://lemontrip.in.evil.test']) {
      env.FRONTEND_URL = invalid;
      assert.throws(verificationPage, /EMAIL_PROVIDER_NOT_CONFIGURED/);
    }
    env.FRONTEND_URL = 'https://lemontrip.in';
    assert.equal(verificationPage().href, 'https://lemontrip.in/verify-email');
  } finally {
    env.FRONTEND_URL = origin;
    if (original === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = original;
  }
});


// Production starts from tracked dist files. Catch a stale sender or GET handler.
test('compiled app sends frontend fragments and serves a non-consuming legacy page', async (t) => {
  const runtime = (name: string) => import(new URL(`../dist/${name}.js`, import.meta.url).href);
  const { env: builtEnv } = await runtime('config');
  Object.assign(builtEnv, { FRONTEND_URL: 'https://example.test', EMAIL_PROVIDER: 'resend', EMAIL_API_KEY: 'mock-only', EMAIL_FROM: 'test@example.test' });
  const { pool: builtPool } = await runtime('db');
  const lookup = t.mock.method(builtPool, 'query', () => { throw new Error('GET must not query the database'); });
  const { app: builtApp } = await runtime('app');
  const { sendVerificationEmail } = await runtime('authProviders');
  const fixture = 'f'.repeat(43);
  await sendVerificationEmail('test@example.test', fixture);
  assert.ok(verificationToken === fixture);
  const listener = builtApp.listen(0);
  t.after(() => listener.close());
  await new Promise<void>(resolve => listener.once('listening', resolve));
  const result = await fetch(`http://127.0.0.1:${listener.address().port}/api/auth/email/verify?token=${fixture}`);
  assert.equal(result.status, 200);
  assert.match(result.headers.get('content-type') ?? '', /text\/html/);
  assert.ok(!(await result.text()).includes(fixture));
  assert.equal(lookup.mock.callCount(), 0);
});

// Set WEB_BACKEND_DIR to run the two real routers against this same isolated database.
test('web registration, rotation and app profile share one account', { skip: !process.env.WEB_BACKEND_DIR }, async (t) => {
  const { pathToFileURL } = await import('node:url');
  const { resolve } = await import('node:path');
  const web = (file: string) => import(pathToFileURL(resolve(process.env.WEB_BACKEND_DIR!, 'src', file)).href);
  process.env.FRONTEND_URL = 'https://example.test';
  process.env.RESEND_API_KEY = 'mock-only';
  const { env: webEnv } = await web('config/env.js');
  const previousSecret = webEnv.jwtSecret;
  webEnv.jwtSecret = env.JWT_SECRET;
  t.after(() => { webEnv.jwtSecret = previousSecret; });
  const { pool: webPool } = await web('config/db.js');
  t.mock.method(webPool, 'query', realPool.query);
  t.mock.method(webPool, 'connect', realPool.connect);
  const { default: website } = await web('app.js');
  const listener = website.listen(0);
  t.after(() => listener.close());
  await new Promise<void>(resolve => listener.once('listening', resolve));
  const url = `http://127.0.0.1:${listener.address().port}/api/v1/auth`;
  const post = (path: string, body: object, bearer = '') => fetch(url + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: bearer && `Bearer ${bearer}` },
    body: JSON.stringify(body),
  });
  const credentials = { name: 'Test User', email: 'shared@example.test', password: 'test-password-123' };
  verificationToken = '';
  await t.test('pending app registration needs confirmation before website login', async () => {
    const pending = { ...credentials, email: 'pending-cross@example.test', platform: 'app' };
    const signup = await fetch(baseUrl + '/api/auth/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(pending),
    });
    assert.equal(signup.status, 202);
    const denied = await post('/login', pending);
    assert.equal(denied.status, 403);
    assert.equal((await denied.json() as { error: { code: string } }).error.code, 'ACCOUNT_PENDING');
    const get = await fetch(url + '/email/verify?token=' + verificationToken, { redirect: 'manual' });
    assert.equal(get.status, 303);
    assert.ok(!get.headers.get('location')?.includes(verificationToken));
    const verify = () => post('/email/verify', { token: verificationToken });
    assert.deepEqual((await Promise.all([verify(), verify()])).map(r => r.status).sort(), [200, 400]);
    assert.equal((await post('/login', pending)).status, 200);
  });
  verificationToken = '';
  const appTemplate = verificationEmails.at(-1);
  const registration = await post('/register', credentials);
  assert.equal(verificationEmails.at(-1), appTemplate);
  assert.equal(registration.status, 201);
  const { data } = await registration.json() as any;
  assert.equal(data.verificationSent, true);
  assert.equal(data.user.emailVerified, false);
  assert.ok(verificationToken);
  assert.ok(!JSON.stringify(data).includes(verificationToken));
  const first = verificationToken;
  const stored = await database.query('SELECT platform,token_hash FROM email_verifications WHERE user_id=$1', [data.user.id]);
  assert.deepEqual(stored.rows, [{ platform: 'website', token_hash: hashOpaqueToken(first) }]);
  assert.equal((await post('/register', credentials)).status, 409);
  assert.equal((await post('/email/send', {})).status, 401);
  assert.equal((await post('/email/send', {}, data.token)).status, 429);
  await database.query("UPDATE email_verifications SET created_at=now()-interval '2 minutes' WHERE user_id=$1", [data.user.id]);
  assert.equal((await post('/email/send', {}, data.token)).status, 200);
  assert.ok(first !== verificationToken);
  assert.equal((await post('/email/verify', { token: first })).status, 400);
  assert.equal((await post('/email/verify', { token: 'x'.repeat(43) })).status, 400);
  const login = await fetch(baseUrl + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...credentials, platform: 'app' }),
  });
  const session = await login.json() as any;
  assert.equal(session.user.id, data.user.id);
  assert.equal(session.user.emailVerified, false);
  const appResend = () => fetch(baseUrl + '/api/auth/email/resend', { method: 'POST', headers: { Authorization: `Bearer ${session.accessToken}` } });
  assert.equal((await appResend()).status, 429);
  const age = () => database.query("UPDATE email_verifications SET created_at=now()-interval '2 minutes' WHERE user_id=$1", [data.user.id]);
  await age();
  assert.equal((await appResend()).status, 200);
  await age();
  assert.equal((await post('/email/send', {}, data.token)).status, 429);
  const redeem = () => post('/email/verify', { token: verificationToken });
  assert.deepEqual((await Promise.all([redeem(), redeem()])).map(r => r.status).sort(), [200, 400]);
  const profile = async (path: string, token: string) => (await fetch(path, { headers: { Authorization: `Bearer ${token}` } })).json() as any;
  assert.equal((await profile(url + '/me', data.token)).data.user.emailVerified, true);
  assert.equal((await profile(baseUrl + '/api/auth/me', session.accessToken)).user.emailVerified, true);
  assert.equal((await database.query('SELECT id FROM users WHERE email=$1', [credentials.email])).rows.length, 1);

  await t.test('website enforces revocation, status and deletion on existing tokens', async () => {
    const webMe = (token: string) => fetch(url + '/me', { headers: { Authorization: `Bearer ${token}` } });
    assert.equal((await webMe(session.accessToken)).status, 200);
    const logout = await fetch(baseUrl + '/api/auth/logout', {
      method: 'POST', headers: { Authorization: `Bearer ${session.accessToken}` },
    });
    assert.equal(logout.status, 204);
    assert.equal((await webMe(session.accessToken)).status, 401);
    await database.query("UPDATE users SET account_status='disabled' WHERE id=$1", [data.user.id]);
    assert.equal((await webMe(data.token)).status, 403);
    assert.equal((await post('/login', credentials)).status, 403);
    await database.query('DELETE FROM users WHERE id=$1', [data.user.id]);
    assert.equal((await webMe(data.token)).status, 401);
  });

  t.mock.method(globalThis, 'fetch', async (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    String(input).startsWith('https://api.resend.com/') ? new Response('{}', { status: 503 }) : originalFetch(input, init));
  const failed = await post('/register', { ...credentials, email: 'failure@example.test' });
  assert.equal(failed.status, 201);
  const result = await failed.json() as any;
  assert.ok(result.data.token);
  assert.equal(result.data.verificationSent, false);
  assert.equal(result.data.user.emailVerified, false);
});
