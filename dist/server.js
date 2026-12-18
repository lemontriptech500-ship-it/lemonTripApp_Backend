import { app } from './app.js';
import { env } from './config.js';
import { pool } from './db.js';
import { warmUpGoogle } from './authProviders.js';
async function startServer() {
    // Bind the port immediately so the host sees the service as up and starts routing
    // (and the app's warm-up ping gets an answer) while the slower connections below open.
    app.listen(env.PORT, () => {
        console.log(`LemonTrip API listening on http://localhost:${env.PORT}`);
    });
    try {
        await pool.query('SELECT 1');
        console.log('PostgreSQL database connected.');
    }
    catch (error) {
        const message = error instanceof Error ? error.message : 'Unknown database connection error';
        console.error(`PostgreSQL database connection failed: ${message}`);
        await pool.end();
        process.exit(1);
    }
    // Pre-open extra DB connections and pre-fetch Google's signing keys so the first sign-in isn't the one that pays for it.
    await Promise.allSettled([pool.query('SELECT 1'), pool.query('SELECT 1'), warmUpGoogle()]);
}
void startServer();
