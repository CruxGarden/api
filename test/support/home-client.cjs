// Opt-in cross-repository contract. Only the test's loopback port and disposable
// bearer are accepted over stdin. No browser, email, Stripe or model connection.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Readable } = require('node:stream');
const { port, accessToken, stage } = JSON.parse(fs.readFileSync(0, 'utf8'));
const view = join(process.env.CRUX_HOME_CHECKOUT, 'apps/home-desktop/garden-view');
const { homeAccount } = require(join(view, 'home-account.cjs'));
const { backup, restore } = require(join(view, 'home-backup.cjs'));
const { connect } = require(join(view, 'gyro-garden.cjs'));
const { startHome } = require(join(process.env.HOME_RUNTIME, 'home.cjs'));
const account = homeAccount(async ({ method, path, headers, body, signal }) => {
  if (path === '/auth/login') {
    const credentials = {
      accessToken,
      refreshToken: 'fixture-only',
      expiresIn: 300,
    };
    return Object.assign(
      Readable.from([Buffer.from(JSON.stringify(credentials))]),
      { statusCode: 200 },
    );
  }
  return new Promise((resolve, reject) => {
    const req = http.request(
      { hostname: '127.0.0.1', port, path, method, headers, signal },
      resolve,
    );
    req.on('error', reject);
    req.end(body);
  });
});
const passphrase = 'disposable fixture recovery phrase';
const marker = 'A recovered note in the Garden';
async function exercise(root) {
  await account.authenticate({
    op: 'login',
    email: 'owner@example.test',
    code: 'test-only',
  });
  if (stage === 'free') {
    const { plans } = await account.billing({ op: 'plans' });
    assert.equal(plans.plan, 'free');
    const result = await account.billing({
      ...plans.choices[0],
      op: 'checkout',
      confirm: true,
      trialDays: plans.trialDays,
      backupsAvailable: plans.backupsAvailable,
      aiAvailable: plans.aiAvailable,
      tax: plans.tax,
    });
    assert.equal(new URL(result.billingUrl).hostname, 'checkout.stripe.com');
    assert.equal((await account.billing({ op: 'plans' })).plans.pending, true);
    assert.equal((await account.usage()).eligible, false);
    return;
  }
  const store = account.remoteStore();
  const directory = join(root, 'Home-v1');
  if (stage === 'paid') {
    fs.mkdirSync(directory);
    assert.equal(
      (await account.billing({ op: 'syncPlan' })).plans.plan,
      'gardener',
    );
    const owner = await startHome(process.env.HOME_RUNTIME, directory);
    try {
      const current = await owner.request({ op: 'read' });
      const saved = await owner.request({
        op: 'create',
        id: current.rows[0].id,
        revision: current.revision,
        value: { title: marker, description: 'Only in the encrypted snapshot' },
      });
      assert.ifError(saved.error);
    } finally {
      await owner.close();
    }
    const job = { directory, store, passphrase };
    const first = await backup(job);
    assert.ok(first.uploadedBytes > 0);
    assert.equal((await backup(job)).uploadedBytes, 0);
    assert.equal((await store.list()).snapshots.length, 2);
    const meter = await account.allowance();
    assert.ok(meter.storageBytes > 0);
    assert.equal(meter.plan, 'gardener');
    const gyro = connect(account);
    let answer = '';
    const response = await gyro.stream({
      signal: new AbortController().signal,
      checkTurn() {},
      onText: (t) => {
        answer += t;
      },
      messages: [
        { role: 'system', content: 'Answer briefly.' },
        { role: 'user', content: 'Hello' },
      ],
    });
    assert.equal(response, 'Welcome home');
    assert.equal(answer, response);
    const usage = await account.usage();
    assert.equal(usage.windows.length, 2);
    for (const w of usage.windows) assert.ok(w.remaining < w.limit);
    return;
  }
  assert.equal(stage, 'recover');
  assert.equal((await account.usage()).eligible, false);
  assert.equal((await account.allowance()).plan, 'free');
  const { snapshots } = await store.list();
  assert.equal(snapshots.length, 2);
  await restore({ directory, store, passphrase, id: snapshots[0].id });
  const restored = await startHome(process.env.HOME_RUNTIME, directory);
  try {
    const current = await restored.request({ op: 'read' });
    assert.ok(current.rows.some((row) => row.title === marker));
  } finally {
    await restored.close();
  }
}
const root = fs.mkdtempSync(join(tmpdir(), 'home-subscription-'));
exercise(root)
  .catch((error) => {
    console.error(
      'Home fixture failed',
      stage,
      error.name,
      error.stack
        ?.split('\n')
        .filter((s) => s.includes('home-client.cjs:'))
        .join(' '),
    );
    process.exitCode = 1;
  })
  .finally(() => {
    account.signOut();
    fs.rmSync(root, { recursive: true, force: true });
  });
