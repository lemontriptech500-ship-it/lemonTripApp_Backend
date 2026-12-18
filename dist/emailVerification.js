import { randomBytes } from 'node:crypto';
import { pool } from './db.js';
import { hashOpaqueToken } from './auth.js';
import { sendVerificationEmail as deliver } from './authProviders.js';
// Lock the account first on both paths. A waiting resend gets a fresh
// READ COMMITTED snapshot for its quota check after the previous commit.
export async function issueVerification(id, platform) {
    const token = randomBytes(32).toString('base64url');
    const client = await pool.connect();
    let email;
    try {
        await client.query('BEGIN');
        const { rows } = await client.query(`SELECT email FROM users WHERE id=$1 AND NOT email_verified AND email IS NOT NULL
       AND account_status IN ('active','pending') FOR UPDATE`, [id]);
        if (!rows[0]?.email) {
            await client.query('ROLLBACK');
            return 'skip';
        }
        email = rows[0].email;
        const recent = await client.query(`SELECT count(*) >= 3 OR max(created_at) > clock_timestamp() - interval '60 seconds' AS limited
       FROM email_verifications WHERE user_id=$1 AND created_at > clock_timestamp() - interval '1 hour'`, [id]);
        if (recent.rows[0].limited) {
            await client.query('ROLLBACK');
            return 'limited';
        }
        await client.query('UPDATE email_verifications SET consumed_at=now() WHERE user_id=$1 AND consumed_at IS NULL', [id]);
        await client.query(`INSERT INTO email_verifications(user_id,platform,token_hash,expires_at)
       VALUES ($1,$2,$3,clock_timestamp()+interval '30 minutes')`, [id, platform, hashOpaqueToken(token)]);
        await client.query('COMMIT');
    }
    catch (error) {
        await client.query('ROLLBACK');
        throw error;
    }
    finally {
        client.release();
    }
    await deliver(email, token);
    return 'sent';
}
export async function consumeVerification(token) {
    if (typeof token !== 'string' || !/^[\w-]{43}$/.test(token))
        return null;
    const result = await pool.query(`WITH owner AS MATERIALIZED (
       SELECT u.id FROM users u JOIN email_verifications v ON v.user_id=u.id
       WHERE v.token_hash=$1 AND NOT u.email_verified AND u.account_status IN ('active','pending')
       FOR UPDATE OF u
     ), consumed AS (
       UPDATE email_verifications v SET consumed_at=clock_timestamp() FROM owner
       WHERE v.user_id=owner.id AND v.token_hash=$1 AND v.consumed_at IS NULL AND v.expires_at>clock_timestamp()
       RETURNING v.user_id
     )
     UPDATE users u SET email_verified=true, account_status='active', updated_at=now()
     FROM consumed WHERE u.id=consumed.user_id
     RETURNING u.id,u.email,u.name,u.first_name,u.last_name,u.phone,u.email_verified,u.phone_verified`, [hashOpaqueToken(token)]);
    return result.rows[0];
}
