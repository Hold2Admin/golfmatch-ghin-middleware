/**
 * Secrets loader with Azure Key Vault integration
 * Key Vault via managed identity (Azure CLI locally, managed identity in Azure).
 * No fallbacks — if Key Vault is unreachable, startup fails explicitly.
 */

const { SecretClient } = require('@azure/keyvault-secrets');
const { DefaultAzureCredential } = require('@azure/identity');

const keyVaultName = 'golfmatch-secrets';
const keyVaultUrl = `https://${keyVaultName}.vault.azure.net`;
const ansi = {
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  reset: '\x1b[0m'
};

let secretsCache;

function formatStartupMessage(symbol, color, message) {
  if (!process.stdout.isTTY || process.env.NO_COLOR === '1') {
    return `${symbol} ${message}`;
  }

  return `${color}${symbol}${ansi.reset} ${message}`;
}


// Every secret the middleware runs on, keyed by the process.env name it is published under.
// Each one exists in golfmatch-secrets; a read that fails or comes back blank stops startup.
const KEY_VAULT_SECRET_NAMES = {
  APPLICATIONINSIGHTS_CONNECTION_STRING: 'applicationinsights-connection-string',
  GHIN_SANDBOX_EMAIL: 'GHIN-SANDBOX-EMAIL',
  GHIN_SANDBOX_PASSWORD: 'GHIN-SANDBOX-PASSWORD',
  GHIN_API_BASE_URL: 'GHIN-API-BASE-URL',
  GHIN_MIDDLEWARE_API_KEY: 'GHIN-MIDDLEWARE-API-KEY',
  GHIN_COURSE_WEBHOOK_URL: 'GHIN-COURSE-WEBHOOK-URL',
  GHIN_COURSE_WEBHOOK_TOKEN: 'GHIN-COURSE-WEBHOOK-TOKEN',
  GHIN_GPA_WEBHOOK_URL: 'GHIN-GPA-WEBHOOK-URL',
  GHIN_GPA_WEBHOOK_TOKEN: 'GHIN-GPA-WEBHOOK-TOKEN',
  GHIN_WEBHOOK_BASE_URL: 'GHIN-WEBHOOK-BASE-URL',
  GHIN_IMPORT_CALLBACK_URL: 'GHIN-IMPORT-CALLBACK-URL',
  GHIN_GPA_CALLBACK_URL: 'GHIN-GPA-CALLBACK-URL',
  GROK_BOT_EVENT_WEBHOOK_URL: 'GROK-BOT-EVENT-WEBHOOK-URL',
  GROK_BOT_EVENT_WEBHOOK_AUTHORIZATION: 'GROK-BOT-EVENT-WEBHOOK-AUTHORIZATION',
  GROK_BOT_EVENT_WEBHOOK_URL_2: 'GROK-BOT-EVENT-WEBHOOK-URL-2',
  GROK_BOT_EVENT_WEBHOOK_AUTHORIZATION_2: 'GROK-BOT-EVENT-WEBHOOK-AUTHORIZATION-2',
  GHIN_CACHE_DB_SERVER: 'GHIN-CACHE-DB-SERVER',
  GHIN_CACHE_DB_NAME: 'GHIN-CACHE-DB-NAME',
  GHIN_CACHE_DB_USER: 'GHIN-CACHE-DB-USER',
  GHIN_CACHE_DB_PASSWORD: 'GHIN-CACHE-DB-PASSWORD',
  AZURE_SQL_USER: 'AZURE-SQL-USER',
  AZURE_SQL_PASSWORD: 'AZURE-SQL-PASSWORD',
  AZURE_SQL_SERVER: 'AZURE-SQL-SERVER',
  AZURE_SQL_DATABASE: 'AZURE-SQL-DATABASE',
  REDIS_PASSWORD: 'REDIS-PASSWORD'
};

async function readSecret(client, secretName) {
  let secret;
  try {
    secret = await client.getSecret(secretName);
  } catch (error) {
    throw new Error(`Key Vault secret ${secretName} could not be read: ${error.message}`);
  }
  const value = String(secret.value).trim();
  if (value.length === 0) {
    throw new Error(`Key Vault secret ${secretName} is blank`);
  }
  return value;
}

/**
 * Load secrets from Key Vault
 */
async function loadSecrets() {
  if (secretsCache) return secretsCache;

  // Try Key Vault first (works with managed identity in Azure and locally with Azure CLI)
  console.log(formatStartupMessage('🔐', ansi.cyan, 'Attempting Key Vault via managed identity'));
  const credential = new DefaultAzureCredential();
  const client = new SecretClient(keyVaultUrl, credential);

  try {
    const envKeys = Object.keys(KEY_VAULT_SECRET_NAMES);
    const secretsPromise = Promise.all(envKeys.map((envKey) => readSecret(client, KEY_VAULT_SECRET_NAMES[envKey])));

    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Key Vault timeout (30s)')), 30000).unref()
    );

    const values = await Promise.race([secretsPromise, timeoutPromise]);
    secretsCache = Object.fromEntries(envKeys.map((envKey, index) => [envKey, values[index]]));

    console.log(formatStartupMessage('✅', ansi.green, 'Secrets loaded from Key Vault'));
    return secretsCache;

  } catch (kvError) {
    throw new Error(`Key Vault unavailable — cannot start without secrets: ${kvError.message}`);
  }
}

module.exports = {
  loadSecrets
};
