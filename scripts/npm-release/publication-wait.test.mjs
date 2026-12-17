import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { digests, main, verificationOptions, verifyPublished } from './release.mjs';

const bytes = Buffer.from('release candidate checked before publication');
const artifact = {
  schemaVersion: 1, name: 'sliver-script', version: '2.0.0-rc.7',
  filename: 'sliver-script-2.0.0-rc.7.tgz', sourceSha: 'a'.repeat(40),
  distTag: 'next', ...digests(bytes),
};
const registryUrl = 'https://registry.npmjs.org/sliver-script';
const tarballUrl = `${registryUrl}/-/${artifact.filename}`;
const attestations = {
  url: `https://registry.npmjs.org/-/npm/v1/attestations/sliver-script@${artifact.version}`,
  provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
};

function document({ includeVersion = true, tag = artifact.version, dist = {} } = {}) {
  return {
    name: artifact.name,
    'dist-tags': tag === undefined ? {} : { next: tag },
    versions: includeVersion ? {
      [artifact.version]: {
        name: artifact.name, version: artifact.version,
        dist: { integrity: artifact.integrity, shasum: artifact.shasum,
          tarball: tarballUrl, attestations, ...dist },
      },
    } : {},
  };
}

function json(value, status = 200) {
  return new Response(JSON.stringify(value), { status });
}

function clock() {
  let elapsed = 0;
  const sleeps = [];
  const retries = [];
  return {
    now: () => elapsed,
    advance: (ms) => { elapsed += ms; },
    sleep: async (ms) => { sleeps.push(ms); elapsed += ms; },
    onRetry: (event) => retries.push(event),
    sleeps, retries,
  };
}

test('publication waits through twenty minutes of npm processing with progress reports', async () => {
  const time = clock();
  let registryReads = 0;
  let downloads = 0;
  const result = await verifyPublished(artifact, {
    ...time,
    fetchImpl: async (url, options) => {
      assert.equal(options.redirect, 'error');
      assert.equal(options.cache, 'no-store');
      if (url === tarballUrl) { downloads += 1; return new Response(bytes); }
      assert.equal(url, registryUrl);
      registryReads += 1;
      return json(document({ includeVersion: time.now() >= 20 * 60_000 }));
    },
  });
  assert.equal(result.version, artifact.version);
  assert.equal(result.dist_tag, 'next');
  assert.equal(result.integrity, artifact.integrity);
  assert.equal(result.provenance_url, attestations.url);
  assert.equal(time.now(), 20 * 60_000);
  assert.equal(registryReads, 41);
  assert.equal(downloads, 1);
  assert.equal(time.retries.length, 40);
  assert.deepEqual(time.sleeps, Array(40).fill(30_000));
  for (let index = 0; index < time.retries.length; index += 1) {
    const event = time.retries[index];
    assert.equal(event.attempt, index + 1);
    assert.equal(event.elapsedMs, index * 30_000);
    assert.equal(event.retryInMs, 30_000);
    assert.match(event.reason, /not visible/);
  }
});

test('publication waits independently for version, tag, provenance and tarball visibility', async () => {
  const time = clock();
  let registryReads = 0;
  let downloads = 0;
  const missingTag = document();
  missingTag['dist-tags'] = {};
  const states = [
    () => json({}, 404),
    () => json(document({ includeVersion: false })),
    () => json(missingTag),
    () => json(document({ tag: '2.0.0-rc.6' })),
    () => json(document({ dist: { attestations: undefined } })),
  ];
  const result = await verifyPublished(artifact, {
    ...time, maxWaitMs: 1_000, pollIntervalMs: 100,
    fetchImpl: async (url) => {
      if (url === tarballUrl) return ++downloads === 1 ? json({}, 404) : new Response(bytes);
      const response = states[registryReads++];
      return response ? response() : json(document());
    },
  });
  assert.equal(result.integrity, artifact.integrity);
  assert.equal(registryReads, 7);
  assert.equal(downloads, 2);
  assert.equal(time.retries.length, 6);
  assert.deepEqual(time.sleeps, Array(6).fill(100));
});

test('publication timeout bounds elapsed time and preserves the last observed failure', async () => {
  const time = clock();
  let reads = 0;
  await assert.rejects(verifyPublished(artifact, {
    ...time, maxWaitMs: 250, pollIntervalMs: 100,
    fetchImpl: async () => { reads += 1; return json(document({ includeVersion: false })); },
  }), (error) => {
    assert.match(error.message, /Timed out waiting for npm publication of sliver-script@2\.0\.0-rc\.7 after 250ms/);
    assert.match(error.message, /Last observed failure: .*not visible/);
    return true;
  });
  assert.equal(reads, 3);
  assert.equal(time.now(), 250);
  assert.deepEqual(time.sleeps, [100, 100, 50]);
  assert.equal(time.retries.at(-1).retryInMs, 50);
});

test('remaining publication budget also bounds the tarball request', async (t) => {
  const time = clock();
  const deadlines = [];
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  const result = await verifyPublished(artifact, {
    ...time, maxWaitMs: 1_000, timeoutMs: 15_000,
    fetchImpl: async (url) => {
      if (url === registryUrl) { time.advance(900); return json(document()); }
      assert.equal(url, tarballUrl);
      return new Response(bytes);
    },
  });
  assert.equal(result.integrity, artifact.integrity);
  assert.deepEqual(deadlines, [1_000, 100]);
  assert.deepEqual(time.sleeps, []);
});

test('a request that consumes the remaining budget prevents another request or sleep', async () => {
  const time = clock();
  const urls = [];
  await assert.rejects(verifyPublished(artifact, {
    ...time, maxWaitMs: 100, pollIntervalMs: 50,
    fetchImpl: async (url) => {
      urls.push(url);
      time.advance(100);
      return json(document());
    },
  }), /Timed out waiting for npm publication/);
  assert.deepEqual(urls, [registryUrl]);
  assert.deepEqual(time.sleeps, []);
});

test('transient registry responses and interrupted body reads recover within the budget', async (t) => {
  const cases = [
    ['HTTP 429', () => json({}, 429)],
    ['HTTP 500', () => json({}, 500)],
    ['HTTP 503', () => json({}, 503)],
    ['transport failure', () => { throw new Error('temporary network failure'); }],
    ['request timeout', () => { throw new DOMException('temporary request timeout', 'TimeoutError'); }],
    ['body read failure', () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error('connection closed while reading')); },
    }))],
  ];
  for (const [name, fail] of cases) await t.test(name, async () => {
    const time = clock();
    let reads = 0;
    const result = await verifyPublished(artifact, {
      ...time, maxWaitMs: 1_000, pollIntervalMs: 50,
      fetchImpl: async (url) => url === tarballUrl ? new Response(bytes) : ++reads === 1 ? fail() : json(document()),
    });
    assert.equal(result.integrity, artifact.integrity);
    assert.equal(reads, 2);
    assert.deepEqual(time.sleeps, [50]);
  });
});

test('invalid or unauthorized registry responses fail immediately', async (t) => {
  const cases = [
    ['HTTP 401', () => json({}, 401), /HTTP 401/],
    ['HTTP 403', () => json({}, 403), /HTTP 403/],
    ['HTTP 422', () => json({}, 422), /HTTP 422/],
    ['invalid JSON', () => new Response('{invalid'), /JSON|Unexpected|property name/i],
    ['invalid metadata', () => json({ name: 'other-package' }), /Unexpected npm registry/],
    ['conflicting SHA-512', () => json(document({ dist: { integrity: 'sha512-wrong' } })), /different tarball integrity/],
    ['conflicting SHA-1', () => json(document({ dist: { shasum: '0'.repeat(40) } })), /different tarball integrity/],
    ['unexpected tarball URL', () => json(document({ dist: { tarball: 'https://example.invalid/package.tgz' } })), /tarball URL/],
    ['invalid provenance URL', () => json(document({ dist: { attestations: { ...attestations, url: 'https://example.invalid/provenance' } } })), /provenance/],
    ['invalid provenance type', () => json(document({ dist: { attestations: { ...attestations, provenance: { predicateType: 'unknown' } } } })), /provenance/],
    ['newer channel version', () => json(document({ tag: '2.0.0-rc.8' })), /newer|backwards|ahead|advanced|supersed/i],
    ['oversized metadata', () => new Response(new Uint8Array(16 * 1024 * 1024 + 1)), /size limit/],
  ];
  for (const [name, response, pattern] of cases) await t.test(name, async () => {
    const time = clock();
    let requests = 0;
    await assert.rejects(verifyPublished(artifact, {
      ...time, maxWaitMs: 1_000, pollIntervalMs: 50,
      fetchImpl: async () => { requests += 1; return response(); },
    }), pattern);
    assert.equal(requests, 1);
    assert.deepEqual(time.sleeps, []);
    assert.deepEqual(time.retries, []);
  });
});

test('tampered or oversized downloaded artifacts fail immediately', async (t) => {
  for (const [name, contents, pattern] of [
    ['tampered bytes', () => new Response('tampered'), /does not match/],
    ['oversized tarball', () => new Response(new Uint8Array(64 * 1024 * 1024 + 1)), /size limit/],
  ]) await t.test(name, async () => {
    const time = clock();
    let requests = 0;
    await assert.rejects(verifyPublished(artifact, {
      ...time, maxWaitMs: 1_000, pollIntervalMs: 50,
      fetchImpl: async (url) => { requests += 1; return url === tarballUrl ? contents() : json(document()); },
    }), pattern);
    assert.equal(requests, 2);
    assert.deepEqual(time.sleeps, []);
    assert.deepEqual(time.retries, []);
  });
});

test('verification configuration accepts only canonical positive integer milliseconds', () => {
  assert.deepEqual(verificationOptions({}), { maxWaitMs: 3_600_000, pollIntervalMs: 30_000 });
  assert.deepEqual(verificationOptions({ RELEASE_VERIFY_TIMEOUT_MS: '5000', RELEASE_VERIFY_INTERVAL_MS: '250' }),
    { maxWaitMs: 5_000, pollIntervalMs: 250 });
  for (const key of ['RELEASE_VERIFY_TIMEOUT_MS', 'RELEASE_VERIFY_INTERVAL_MS']) {
    for (const value of ['', '0', '-1', '01', '+1', ' 1000', '1000 ', '1000\n', '1000\r\n', '1.5', '1e3', 'Infinity', 'NaN', '9007199254740992']) {
      assert.throws(() => verificationOptions({ [key]: value }), undefined, `${key}=${JSON.stringify(value)}`);
    }
  }
});

test('verify-published command applies environment timing, reports progress and records verified outputs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'npm-publication-command-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const releaseDirectory = join(directory, 'release');
  await mkdir(releaseDirectory);
  const { distTag, ...record } = artifact;
  await writeFile(join(releaseDirectory, artifact.filename), bytes);
  await writeFile(join(releaseDirectory, 'release.json'), JSON.stringify(record));
  const outputFile = join(directory, 'github-output');
  let elapsed = 0;
  let registryReads = 0;
  const deadlines = [];
  const progress = [];
  const logged = [];
  const firstRetry = Promise.withResolvers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  syncBuiltinESMExports();
  t.after(() => { t.mock.timers.reset(); syncBuiltinESMExports(); });
  t.mock.method(performance, 'now', () => elapsed);
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    deadlines.push(ms);
    return new AbortController().signal;
  });
  t.mock.method(globalThis, 'fetch', async (url) => {
    if (url === tarballUrl) return new Response(bytes);
    assert.equal(url, registryUrl);
    registryReads += 1;
    return json(document({ includeVersion: registryReads > 1 }));
  });
  t.mock.method(console, 'error', (message) => { progress.push(message); firstRetry.resolve(); });
  t.mock.method(console, 'log', (message) => logged.push(message));
  const command = main('verify-published', {
    RELEASE_TAG: `v${artifact.version}`, RELEASE_SHA: artifact.sourceSha,
    RELEASE_DIR: releaseDirectory, GITHUB_OUTPUT: outputFile,
    RELEASE_VERIFY_TIMEOUT_MS: '5000', RELEASE_VERIFY_INTERVAL_MS: '2000',
  });
  await Promise.race([firstRetry.promise, command.then(() => assert.fail('command should wait before completing'))]);
  assert.match(progress[0], /sliver-script@2\.0\.0-rc\.7.*Attempt 1, 0s elapsed, retry in 2s.*not visible/);
  assert.deepEqual(deadlines, [5_000]);
  elapsed = 2_000;
  t.mock.timers.tick(2_000);
  const result = await command;
  assert.equal(result.integrity, artifact.integrity);
  assert.equal(registryReads, 2);
  assert.equal(progress.length, 1);
  assert.deepEqual(deadlines, [5_000, 3_000, 3_000]);
  assert.deepEqual(JSON.parse(logged[0]), result);
  assert.equal(await readFile(outputFile, 'utf8'), Object.entries(result).map(([key, value]) => `${key}=${value}\n`).join(''));
});

test('publish workflow leaves time for registry processing within each job deadline', async () => {
  const workflow = (await readFile(new URL('../../.github/workflows/npm-publish.yml', import.meta.url), 'utf8')).replace(/\r\n/g, '\n');
  const jobs = [...workflow.matchAll(/^  ([a-z][a-z-]*):\n([\s\S]*?)(?=^  [a-z][a-z-]*:\n|$(?![\s\S]))/gm)];
  const verificationJob = (name) => {
    const source = jobs.find(([, job]) => job === name)?.[2];
    assert.ok(source, `missing ${name} job`);
    const jobMinutes = Number(/timeout-minutes: (\d+)/.exec(source)?.[1]);
    const steps = source.split(/^      - /m);
    const verification = steps.find((step) => step.includes('run: node scripts/npm-release/release.mjs verify-published'));
    assert.ok(verification, `missing ${name} publication verification`);
    const env = {};
    for (const [, key, value] of verification.matchAll(/(RELEASE_VERIFY_(?:TIMEOUT|INTERVAL)_MS): ['"]?(\d+)['"]?/g)) env[key] = value;
    assert.deepEqual(Object.keys(env).sort(), ['RELEASE_VERIFY_INTERVAL_MS', 'RELEASE_VERIFY_TIMEOUT_MS']);
    const options = verificationOptions(env);
    assert.ok(jobMinutes * 60_000 > options.maxWaitMs, `${name} job must leave time for setup and cleanup`);
    return options;
  };
  assert.deepEqual(verificationJob('publish'), { maxWaitMs: 3_600_000, pollIntervalMs: 30_000 });
  assert.deepEqual(verificationJob('dry-run'), { maxWaitMs: 300_000, pollIntervalMs: 30_000 });
});

test('invalid verification timing fails before contacting the registry', async () => {
  for (const key of ['maxWaitMs', 'pollIntervalMs', 'timeoutMs']) {
    for (const value of [0, -1, NaN, Infinity]) {
      let requests = 0;
      await assert.rejects(verifyPublished(artifact, {
        [key]: value, fetchImpl: async () => { requests += 1; return json(document()); },
      }));
      assert.equal(requests, 0, `${key}=${value}`);
    }
  }
});
