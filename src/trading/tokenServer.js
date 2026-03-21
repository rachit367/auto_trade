'use strict';

/**
 * tokenServer.js
 *
 * Handles Upstox OAuth flow for LIVE mode:
 *  GET  /auth      → redirects browser to Upstox login page
 *  GET  /callback  → receives auth code, exchanges for access token,
 *                    writes UPSTOX_LIVE_TOKEN to .env, updates process.env
 *
 * In SANDBOX mode these routes still exist but are informational only.
 *
 * Token exchange uses the official upstox-js-sdk LoginApi.
 * Signature: LoginApi.token(apiVersion, opts, callback)
 *   opts: { code, clientId, clientSecret, redirectUri, grantType }
 */

const UpstoxClient = require('upstox-js-sdk');
const fs = require('fs');
const path = require('path');
const config = require('../config/config');
const logger = require('../utils/logger');

const ENV_FILE_PATH = path.join(__dirname, '..', '..', '.env');
const API_VERSION = '2.0';

// ── Helpers ────────────────────────────────────────────────────

/**
 * Builds the Upstox OAuth authorization URL for live login.
 */
function generateAuthUrl() {
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: config.UPSTOX_API_KEY,
    redirect_uri: config.UPSTOX_REDIRECT_URI,
  });
  return `${config.UPSTOX_BASE_URL}/v2/login/authorization/dialog?${params.toString()}`;
}

/**
 * Exchanges an authorization code for an access token using SDK LoginApi.
 * @param {string} code - The auth code received from Upstox redirect.
 * @returns {Promise<string>} The new access token.
 */
async function exchangeCodeForToken(code) {
  return new Promise((resolve, reject) => {
    const api = new UpstoxClient.LoginApi();

    const opts = {
      code,
      clientId:     config.UPSTOX_API_KEY,
      clientSecret: config.UPSTOX_API_SECRET,
      redirectUri:  config.UPSTOX_REDIRECT_URI,
      grantType:    'authorization_code',
    };

    api.token(API_VERSION, opts, (error, data) => {
      if (error) {
        logger.error(`[TokenServer] SDK token exchange error: ${JSON.stringify(error?.response?.body || error)}`);
        return reject(new Error(error?.message || 'Token exchange failed'));
      }
      // SDK model TokenResponse uses camelCase
      const token = data?.accessToken || data?.access_token;
      if (!token) return reject(new Error('No access token in response'));
      resolve(token);
    });
  });
}

/**
 * Writes the new live token to .env and updates process.env immediately.
 * @param {string} token
 */
function persistLiveToken(token) {
  try {
    let envContent = fs.readFileSync(ENV_FILE_PATH, 'utf8');

    if (envContent.includes('UPSTOX_LIVE_TOKEN=')) {
      envContent = envContent.replace(
        /^UPSTOX_LIVE_TOKEN=.*$/m,
        `UPSTOX_LIVE_TOKEN=${token}`
      );
    } else {
      envContent += `\nUPSTOX_LIVE_TOKEN=${token}`;
    }

    fs.writeFileSync(ENV_FILE_PATH, envContent, 'utf8');
    process.env.UPSTOX_LIVE_TOKEN = token;

    logger.info('[TokenServer] ✅ UPSTOX_LIVE_TOKEN updated in .env and process.env');
  } catch (err) {
    logger.error(`[TokenServer] Failed to persist token: ${err.message}`);
    throw err;
  }
}

/**
 * Registers /auth and /callback routes on the Express app.
 * @param {import('express').Application} app
 */
function registerTokenRoutes(app) {
  // ── GET /auth ─────────────────────────────────────────────
  app.get('/auth', (req, res) => {
    if (config.UPSTOX_MODE !== 'live') {
      return res.status(200).send(`
        <html><body>
          <h2>🧪 Sandbox Mode Active</h2>
          <p>You are running in <strong>sandbox</strong> mode. No OAuth login is needed.</p>
          <p>To get a sandbox token, visit:
            <a href="https://account.upstox.com/developer/apps#sandbox" target="_blank">
              account.upstox.com/developer/apps#sandbox
            </a>
          </p>
          <p>Paste the token as <code>UPSTOX_SANDBOX_TOKEN</code> in your <code>.env</code> file.</p>
        </body></html>
      `);
    }

    const authUrl = generateAuthUrl();
    logger.info(`[TokenServer] Redirecting to Upstox login → ${authUrl}`);
    res.redirect(authUrl);
  });

  // ── GET /callback ─────────────────────────────────────────
  app.get('/callback', async (req, res) => {
    const { code, error } = req.query;

    if (error) {
      logger.error(`[TokenServer] OAuth error from Upstox: ${error}`);
      return res.status(400).send(`
        <html><body>
          <h2>❌ Login Failed</h2>
          <p>Upstox returned an error: <strong>${error}</strong></p>
          <p>Please try again via <a href="/auth">/auth</a></p>
        </body></html>
      `);
    }

    if (!code) {
      return res.status(400).send(`
        <html><body>
          <h2>❌ Missing Code</h2>
          <p>No authorization code was received. Please try again via <a href="/auth">/auth</a></p>
        </body></html>
      `);
    }

    try {
      const token = await exchangeCodeForToken(code);
      persistLiveToken(token);
      logger.info('[TokenServer] 🔴 Live token refreshed. App is now LIVE!');

      res.send(`
        <html><body>
          <h2>✅ Live Token Refreshed!</h2>
          <p>Your access token has been updated and saved automatically.</p>
          <p>The app is now running in <strong>🔴 LIVE</strong> mode.</p>
          <p>You can close this window.</p>
        </body></html>
      `);
    } catch (err) {
      logger.error(`[TokenServer] Token exchange failed: ${err.message}`);
      res.status(500).send(`
        <html><body>
          <h2>❌ Token Exchange Failed</h2>
          <p>${err.message}</p>
          <p>Please try again via <a href="/auth">/auth</a></p>
        </body></html>
      `);
    }
  });
}

module.exports = {
  registerTokenRoutes,
  generateAuthUrl,
  exchangeCodeForToken,
  persistLiveToken,
};
