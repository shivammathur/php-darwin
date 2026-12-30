const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { digest, origins } = require('../installer/install-extensions.cjs');
const { r2 } = require('../lib/r2.cjs');
const { quotaDelay } = require('../lib/github-rate-limit.cjs');
const { githubRead } = require('../lib/github-read.cjs');

// Release and recovery only: no added work in the installation fast path.
function command(program, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'], timeout: 180000 });
    let output = '', diagnostic = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk).slice(-8192); });
    child.on('error', reject);
    child.on('close', async code => {
      if (code === 0) return resolve(output.trim());
      const error = new Error(`${program} exited ${code}: ${diagnostic.trim()}`);
      if (program === 'gh' && /(?:API|secondary) rate limit|abuse detection/i.test(diagnostic)) {
        error.rateLimited = true;
        error.retryAfterMs = 60000;
        if (!args.includes('rate_limit') && /API rate limit exceeded/i.test(diagnostic)) {
          try { error.retryAfterMs = quotaDelay(JSON.parse(await command('gh', ['api', 'rate_limit'], options))); }
          catch { /* An unavailable quota endpoint must not hide the failure. */ }
        }
      }
      // Curl still writes transfer metrics when it times out. Keep stdout
      // available to the reader without exposing arbitrary command output in logs.
      Object.defineProperty(error, 'output', { value: output.trim() });
      reject(error);
    });
  });
}
function retryPolicy({ wait = ms => new Promise(resolve => setTimeout(resolve, ms)), budget = 12,
  attempts = 3, delay = 1000 } = {}) {
  return async (label, work) => {
    for (let attempt = 1; ; attempt++) {
      try { return await work(); }
      catch (error) {
        // Bound both an individual operation and all recovery work in the job.
        // Every error gets the same bounded recovery; validation still runs on each attempt.
        if (attempt >= attempts || budget-- <= 0) throw error;
        const pause = Math.min(Math.max(delay * 2 ** (attempt - 1), error.retryAfterMs || 0),
          error.rateLimited ? 3600000 : 30000);
        console.warn(`${label}: transfer failed; recovery attempt ${attempt + 1}/${attempts} in ${pause / 1000} seconds (${budget} remain for this job)`);
        await wait(pause);
      }
    }
  };
}
function httpError(status, label) {
  return new Error(`${label}: HTTP ${status}`);
}
function readDiagnostic(output, headerFile, downloaded) {
  const [status = '', timing = ''] = String(output || '').split('\n');
  const values = timing.split(' '), result = { http_status: /^\d{3}$/.test(status) ? Number(status) : 0 };
  ['dns_seconds', 'connect_seconds', 'tls_seconds', 'first_byte_seconds', 'total_seconds', 'received_bytes'].forEach((name, i) => {
    if (/^\d+(?:\.\d+)?$/.test(values[i] || '')) result[name] = Number(values[i]);
  });
  if (/^[\d.]+$/.test(values[6] || '')) result.http_version = values[6];
  if (/^[\da-fA-F:.]+$/.test(values[7] || '')) result.remote_ip = values[7];
  result.saved_bytes = fs.existsSync(downloaded) ? fs.statSync(downloaded).size : 0;
  let headers = {};
  if (fs.existsSync(headerFile)) for (const line of fs.readFileSync(headerFile, 'utf8').split(/\r?\n/)) {
    if (line.startsWith('HTTP/')) headers = {};
    const match = line.match(/^(cf-ray|cf-cache-status|age|content-length|content-range|retry-after):\s*([\w ,./:-]{1,100})$/i);
    if (match) headers[match[1].toLowerCase()] = match[2];
  }
  return { ...result, headers };
}
async function githubJSON(route, { run = command, retry = retryPolicy(), paginate = false } = {}) {
  if (run === command) return JSON.parse(await githubRead(['api', ...(paginate ? ['--paginate', '--slurp'] : []), route]));
  return retry(`Read ${route}`, async () => JSON.parse(await run('gh',
    ['api', ...(paginate ? ['--paginate', '--slurp'] : []), route])));
}
async function releaseAssets(tag, {run, retry}) {
  const route = 'repos/shivammathur/php-darwin/releases';
  const record = await githubJSON(`${route}/tags/${tag}`, {run, retry});
  // The release response already contains the inventory. Listing every page
  // again per upload job would multiply API usage by the number of variants.
  if (Array.isArray(record.assets)) return record.assets;
  return (await githubJSON(`${route}/${record.id}/assets?per_page=100`, {run, retry, paginate: true})).flat();
}
async function workflowJobs(route, attempts, options = {}) {
  if (!Number.isSafeInteger(attempts) || attempts < 1) throw new Error('Invalid source run attempt');
  const jobs = new Map();
  // The run-wide jobs endpoint can return 502 for large cancelled matrices.
  // Explicit attempts also retain successful jobs omitted from partial reruns.
  for (let attempt = 1; attempt <= attempts; attempt++) {
    const pages = await githubJSON(`${route}/attempts/${attempt}/jobs?per_page=25`, { ...options, paginate: true });
    for (const job of pages.flatMap(page => page.jobs)) jobs.set(job.name, job);
  }
  return [...jobs.values()];
}
function publicReader({ directory, run = command, report = { reads: [] } }) {
  async function read(file, base, { fresh = true, resume = false } = {}) {
    const name = path.basename(file), downloaded = path.join(directory, `verify-${name}`);
    const headers = `${downloaded}.headers`;
    const partial = `${downloaded}.partial`, expected = fs.readFileSync(file);
    const prefix = resume && fs.existsSync(partial) ? fs.readFileSync(partial) : Buffer.alloc(0);
    const offset = prefix.length;
    let output = '', failure, verified = false;
    let assembled = 0;
    try {
      let transportError;
      try {
        output = await run('curl', ['-q', '--fail', '--silent', '--show-error', '--location',
          '--proto', '=https', '--proto-redir', '=https', '--connect-timeout', '5', '--max-time', '45',
          ...(offset ? ['--range', `${offset}-`] : []),
          '--output', downloaded, '--dump-header', headers, '--write-out',
          '%{http_code}\n%{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{time_total} %{size_download} %{http_version} %{remote_ip}',
          `${base}/${name}${fresh ? `?verify=${Date.now()}` : ''}`]);
      } catch (error) { transportError = error; output = error.output || ''; }
      const status = output.split('\n')[0];
      const received = fs.existsSync(downloaded) ? fs.readFileSync(downloaded) : Buffer.alloc(0);
      let complete = received;
      if (status === '206') {
        const range = readDiagnostic(output, headers, downloaded).headers['content-range'];
        if (!offset || range !== `bytes ${offset}-${expected.length - 1}/${expected.length}`) {
          throw new Error(`Invalid Content-Range: ${name}`);
        }
        complete = Buffer.concat([prefix, received]);
      }
      // A server may ignore Range and return the full object; replace the prefix
      // in that case. Authenticate every retained byte against the local archive.
      if (resume && ['200', '206'].includes(status)) {
        assembled = complete.length;
        if (complete.length > expected.length || !complete.equals(expected.subarray(0, complete.length))) {
          throw new Error(`Checksum/size mismatch: ${name}`);
        }
        if (complete.length === expected.length && digest(complete) === digest(expected)) {
          verified = true; return true;
        }
        if (transportError && complete.length) fs.writeFileSync(partial, complete, { mode: 0o600 });
      }
      if (/^[45]\d{2}$/.test(status)) {
        const error = httpError(status, `Verify ${name}`);
        const after = readDiagnostic(output, headers, downloaded).headers['retry-after'];
        const delay = /^\d+$/.test(after || '') ? Number(after) * 1000 : Date.parse(after) - Date.now();
        if (Number.isFinite(delay) && delay > 0) error.retryAfterMs = Math.min(delay, 30000);
        throw error;
      }
      if (transportError) throw transportError;
      if (status !== '200' && !(resume && status === '206')) throw httpError(status, `Verify ${name}`);
      if (complete.length !== expected.length || digest(complete) !== digest(expected)) {
        throw new Error(`Checksum/size mismatch: ${name}`);
      }
      verified = true;
      return true;
    } catch (error) {
      failure = error;
      output = error.output || output;
      throw error;
    } finally {
      const diagnostic = { file: name, origin: base.startsWith('https://github.com/') ? 'github' : 'cloudflare',
        ...readDiagnostic(output, headers, downloaded), ...(offset ? { resume_offset: offset } : {}),
        ...(assembled ? { assembled_bytes: assembled } : {}), verified, ...(failure ? { error: failure.message } : {}) };
      report.reads.push(diagnostic);
      console.log(`Publication read: ${JSON.stringify(diagnostic)}`);
      fs.rmSync(downloaded, { force: true });
      fs.rmSync(headers, { force: true });
    }
  }
  return read;
}
function transfers({ directory, env, endpoint, run = command, retry = retryPolicy(),
  cloudflareRetry = retryPolicy({ attempts: 3, budget: 12, delay: 1000 }) }) {
  const repo = 'shivammathur/php-darwin';
  const inventories = new Map();
  const releaseOrigin = (index, release) => origins[index].replace(/\/[^/]+$/, '/' + release);
  const report = { github_reused: 0, github_uploaded: 0, cloudflare_reused: 0, cloudflare_uploaded: 0, reads: [] };
  async function refreshAssets(release) {
    const assets = new Map((await releaseAssets(release, {run, retry})).map(asset => [asset.name, asset]));
    inventories.set(release, assets);
    return assets;
  }
  const read = publicReader({ directory, run, report });
  async function github(file, immutable, release = 'extensions', isCurrent) {
    const name = path.basename(file), bytes = fs.readFileSync(file), sha = digest(bytes);
    const matches = asset => asset && asset.state !== 'starter' &&
      asset.size === bytes.length && asset.digest === `sha256:${sha}`;
    let uncertain = false;
    return retry(`GitHub ${name}`, async () => {
      // Reconcile after a lost upload response before trying another upload.
      const assets = !immutable || !inventories.has(release) || uncertain ? await refreshAssets(release) : inventories.get(release);
      const previous = assets.get(name);
      if (matches(previous)) {
        report.github_reused++;
        console.log(`Reused verified GitHub asset: ${name}`);
        return;
      }
      if (previous && immutable) {
        await read(file, releaseOrigin(0, release), { fresh: false });
        report.github_reused++;
        return;
      }
      // Check after the inventory read on every attempt. Never let a stale
      // writer delete a newer asset by name between lookup and upload.
      if (isCurrent && !(await isCurrent())) return false;
      // An upload can be visible by name before GitHub finishes storing
      // it. Only remove an abandoned starter after the transfer window.
      if (isCurrent && previous?.state === 'starter' && !(Date.parse(previous.created_at) <= Date.now() - 30 * 60 * 1000)) {
        throw new Error(`GitHub upload still in progress: ${name}`);
      }
      uncertain = true;
      if (isCurrent && previous) {
        if (!Number.isSafeInteger(previous.id) || previous.id < 1) throw new Error('Invalid release asset ID');
        await run('gh', ['api', '--method', 'DELETE', `repos/${repo}/releases/assets/${previous.id}`]);
      }
      // The separate PHP repackager owns a rollback copy and retains its
      // existing replacement policy. Extension writers never clobber by name.
      const replace = !immutable && !isCurrent ? ['--clobber'] : [];
      await run('gh', ['release', 'upload', release, file, '--repo', repo, ...replace]);
      report.github_uploaded++;
      assets.set(name, { name, size: bytes.length, digest: `sha256:${sha}` });
      console.log(`Uploaded GitHub asset: ${name}`);
    }).catch(async error => {
      if (isCurrent && !error.rateLimited) {
        // A competing writer can finish the same replacement during our
        // final attempt. Reconcile by digest without another destructive write.
        const verified = await retry(`Confirm GitHub ${name}`, async () => {
          if (!(await isCurrent())) return false;
          if (!matches((await refreshAssets(release)).get(name))) throw error;
          return true;
        }).catch(() => undefined);
        if (verified === false) return false;
        if (verified) {
          report.github_reused++;
          console.log(`Confirmed concurrent GitHub publication: ${name}`);
          return;
        }
      }
      throw new Error(`GitHub publication failed: ${name}; ${error.message}`, { cause: error });
    });
  }
  const store = r2({ endpoint, env, run, retry: cloudflareRetry });
  async function mirror(file, immutable, release = 'extensions') {
    const name = path.basename(file);
    try {
      const result = await store.ensure(file, `${release}/${name}`, { immutable });
      // Public delivery is checked only after the origin is verified. An edge
      // outage retries the read without reuploading an already correct object.
      let attempt = 0;
      await cloudflareRetry(`Public Cloudflare ${name}`, () =>
        read(file, releaseOrigin(1, release), { fresh: ++attempt > 1 || !immutable || result.uploaded, resume: immutable }));
      report[result.uploaded ? 'cloudflare_uploaded' : 'cloudflare_reused']++;
      return result;
    } catch (error) {
      throw new Error(`Cloudflare publication failed: ${name}; ${error.message}`, { cause: error });
    } finally { fs.rmSync(path.join(directory, `verify-${name}.partial`), { force: true }); }
  }
  // R2 is the atomic commit point. GitHub release uploads have no If-Match,
  // so a slower writer must reconcile the latest committed bytes after a race.
  async function publishMutable(file, render) {
    const name = path.basename(file), key = `extensions/${name}`;
    let committed = false;
    const current = () => cloudflareRetry(`Confirm R2 ${key}`, () => store.head(key));
    for (let attempt = 0; attempt < 8; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(2000, 100 * 2 ** attempt)));
      let etag = await store.snapshot(key, file);
      if (!committed) {
        const bytes = await render(etag ? fs.readFileSync(file) : null);
        fs.writeFileSync(file, bytes);
        const result = await store.ensure(file, key, {immutable: false, ifMatch: etag});
        if (result.conflict) continue;
        etag = result.etag;
        committed = true;
        report[result.uploaded ? 'cloudflare_uploaded' : 'cloudflare_reused']++;
      }
      if (!etag) throw new Error(`Committed R2 object disappeared: ${key}`);
      try {
        await cloudflareRetry(`Public Cloudflare ${name}`, () => read(file, origins[1], {fresh: true}));
        const isCurrent = async () => (await current())?.ETag === etag;
        if ((await github(file, false, 'extensions', isCurrent)) === false) continue;
      } catch (error) {
        if ((await current())?.ETag !== etag) continue;
        throw error;
      }
      if ((await current())?.ETag === etag) return;
      // Our edit is already in the history. Mirroring the new snapshot must
      // never reapply it on top of a later update to the same pack.
    }
    throw new Error(`Concurrent publication did not settle: ${key}`);
  }
  return { github, mirror, publishMutable, report };
}
module.exports = { command, retryPolicy, httpError, readDiagnostic, publicReader, githubJSON, releaseAssets, workflowJobs, transfers };
