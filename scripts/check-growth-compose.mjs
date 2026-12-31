import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// Render Compose with disposable values only. No daemon, app, provider or mailer is started.
const root = fileURLToPath(new URL('../', import.meta.url));
const fixture = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot,
  ProgramFiles: process.env.ProgramFiles, ProgramData: process.env.ProgramData,
  APPDATA: process.env.APPDATA, LOCALAPPDATA: process.env.LOCALAPPDATA,
  DOCKER_CONFIG: process.env.DOCKER_CONFIG,
  HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE,
  DATABASE_URL: 'postgresql://fixture/db', WORK_NOTIFY_URL: 'postgresql://fixture/db',
  ENCRYPTION_MASTER_KEY: '0'.repeat(64), POSTGRES_PASSWORD: 'fixture',
  PUBLIC_APP_URL: 'https://example.test', S3_ENDPOINT: 'https://storage.example.test',
  S3_BUCKET: 'fixture', S3_ACCESS_KEY_ID: 'fixture', S3_SECRET_ACCESS_KEY: 'fixture',
  COMPOSE_DISABLE_ENV_FILE: '1' };
const flags = ['GROWTH_AUTOMATION_TRIAL', 'PIPELINE_FAST_PORTRAIT_FRAMING', 'PIPELINE_DUAL_ENCODING',
  'PIPELINE_FAST_FIRST_RENDER', 'PIPELINE_PARALLEL_OUTPUTS', 'PIPELINE_HOSTED_FIRST_PASS',
  'PIPELINE_SIGNAL_CACHE', 'WORKER_DELAYED_RETRIES', 'WORKER_SPLIT_CONCURRENCY'];
const products = ['STARTER', 'PRO', 'ENTERPRISE'].flatMap(tier =>
  ['','_YEARLY'].map(suffix => 'CREEM_PRODUCT_' + tier + suffix));
for (const enabled of [false, true]) {
  const toggle = String(enabled);
  const secret = enabled ? 'fixture' : '';
  const origin = enabled ? 'http://api:4100' : '';
  const env = { ...fixture };
  if (enabled) {
    for (const key of [...flags, 'GROWTH_PAYMENT_REMINDERS', 'GROWTH_BEHAVIORAL_OFFERS']) env[key] = toggle;
    for (const key of products) env[key] = 'prod_' + key;
    env.GROWTH_COUNTER_SECRET = secret;
    env.GROWTH_COUNTER_API_ORIGIN = origin;
  }
  const services = name => JSON.parse(execFileSync('docker', ['compose', '-f', 'docker-compose.' + name + '.yml',
    '--profile', '*', 'config', '--format', 'json'], { cwd: root, env, encoding: 'utf8' })).services;
  // Even accidental host settings must not expose sandbox discounts in production.
  env.GROWTH_STARTER_PREVIEW = 'true';
  env.GROWTH_TEST_MONTH_CODE = env.GROWTH_TEST_YEAR_CODE = 'fixture';
  const prod = services('prod');
  for (const name of ['api','worker','worker-render','worker-jobs','worker-gpu','web']) {
    for (const key of ['GROWTH_STARTER_PREVIEW','GROWTH_TEST_MONTH_CODE','GROWTH_TEST_YEAR_CODE'])
      assert.equal(prod[name].environment[key], undefined, name + '.' + key);
    assert.notEqual(prod[name].environment.GROWTH_NEW_FREE_HD, 'true');
  }
  for (const flag of ['GROWTH_FREE_RECOVERY','GROWTH_CONTEXTUAL_OFFERS','GROWTH_TRIAL_PILOT','GROWTH_NEW_FREE_HD'])
    assert.equal(prod.api.environment[flag], 'false', flag);
  assert.equal(prod.api.environment.GROWTH_PILOT_PERCENT, '0');
  assert.equal(prod.web.build.args.NEXT_PUBLIC_NEW_FREE_HD, 'false');
  const standalone = services('worker').worker.environment;
  for (const worker of [standalone, ...['worker','worker-render','worker-jobs','worker-gpu'].map(k => prod[k].environment)]) {
    for (const key of flags) assert.equal(worker[key], toggle, key);
  }
  for (const key of products) assert.equal(prod.api.environment[key], env[key] ?? '', key);
  for (const name of ['api', 'web', 'worker']) assert.equal(prod[name].environment.GROWTH_COUNTER_SECRET, secret);
  assert.equal(prod.web.environment.GROWTH_COUNTER_API_ORIGIN, origin);
  assert.equal(prod.worker.environment.GROWTH_PAYMENT_REMINDERS, toggle);
  assert.equal(prod.api.environment.GROWTH_BEHAVIORAL_OFFERS, toggle);
  assert.equal(prod.worker.environment.GROWTH_APPROVED_CAMPAIGNS, '');
  assert.equal(standalone.GROWTH_COUNTER_SECRET, undefined);
  assert.equal(prod.web.environment.CREEM_API_KEY, undefined);
}
console.log('Production and standalone worker Compose checks passed with defaults and overrides.');
