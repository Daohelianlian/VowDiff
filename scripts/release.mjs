import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseEnv } from 'node:util';
import { loadEnv } from 'vite';
import { createCosClient } from '../server/cos.mjs';

const bucket = 'web-j-1306092557';
const prefix = 'vowdiff/';
const site = 'https://web-j.escnsoft.com';
const indexKey = prefix + 'index.html';
const assetName = /^[\w-]+-[\w-]{8,}\.[a-z0-9]+$/;
const contentTypes = {
  js: 'application/javascript; charset=utf-8', css: 'text/css; charset=utf-8', json: 'application/json; charset=utf-8',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', avif: 'image/avif', gif: 'image/gif',
  svg: 'image/svg+xml', ico: 'image/x-icon', woff: 'font/woff', woff2: 'font/woff2',
};
const hash = body => createHash('sha256').update(body).digest('hex');

async function readEnv(path) {
  return parseEnv(await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '';
    throw error;
  }));
}

function publisher(config) {
  const secretId = config.VOWDIFF_PUBLISH_SECRET_ID?.trim();
  const secretKey = config.VOWDIFF_PUBLISH_SECRET_KEY?.trim();
  if (!secretId || !secretKey) throw new Error('请在 .env.release.local 中配置上海桶的 VOWDIFF_PUBLISH_SECRET_ID 和 VOWDIFF_PUBLISH_SECRET_KEY。');
  return createCosClient({ bucket, region: 'ap-shanghai', prefix, secretId, secretKey });
}

async function getObject(cos, key) {
  const response = await cos('GET', key);
  if (response.statusCode !== 200) {
    response.resume();
    return { status: response.statusCode };
  }
  const chunks = [];
  for await (const chunk of response) chunks.push(chunk);
  return { status: 200, body: Buffer.concat(chunks) };
}

async function putObject(cos, key, body, headers) {
  const response = await cos('PUT', key, { body, headers });
  response.resume();
  return response.statusCode;
}

async function requireObject(cos, key) {
  const { status, body } = await getObject(cos, key);
  if (status !== 200) throw new Error(`读取 ${bucket}/${key} 失败，HTTP ${status}。请核对前端发布权限。`);
  return body;
}

async function verifyPublic(path, expected) {
  for (let attempt = 0; attempt < 5; attempt++) {
    const matched = await fetch(site + '/' + prefix + path, {
      signal: AbortSignal.timeout(5000), headers: { 'Cache-Control': 'no-cache' },
    }).then(async response => {
      if (response.ok) return hash(Buffer.from(await response.arrayBuffer())) === expected;
      await response.body?.cancel();
      return false;
    }).catch(() => false);
    if (matched) return;
    if (attempt < 4) await delay(1500);
  }
  throw new Error(`公网校验未通过 ${path}。请核对 COS 内容和缓存后重试。`);
}

async function stageAsset(cos, name, body) {
  const key = prefix + 'assets/' + name;
  const current = await getObject(cos, key);
  if (current.status === 404) {
    const status = await putObject(cos, key, body, {
      'content-type': contentTypes[name.split('.').at(-1)] ?? 'application/octet-stream',
      'cache-control': 'public, max-age=31536000, immutable', 'x-cos-forbid-overwrite': 'true',
    });
    if (status !== 200 && status !== 409) throw new Error(`上传 ${bucket}/${key} 失败，HTTP ${status}。`);
  }
  const stored = current.status === 200 ? current.body : await requireObject(cos, key);
  if (hash(stored) !== hash(body)) throw new Error(`同名静态资源内容不同，请重新构建或核对 ${key}。`);
}

function productionApiOrigin() {
  const { VITE_VOWDIFF_API_ORIGIN: origin } = loadEnv('production', process.cwd(), 'VITE_VOWDIFF_API_ORIGIN');
  const url = URL.parse(origin ?? '');
  if (!url || url.protocol !== 'https:' || url.origin !== origin) {
    throw new Error('VITE_VOWDIFF_API_ORIGIN 必须为 HTTPS 来源地址，可包含端口。');
  }
  return origin;
}

async function prepare(cos, apiOrigin) {
  const next = await readFile('dist/index.html');
  const names = (await readdir('dist/assets')).sort();
  const linked = [...next.toString('utf8').matchAll(/(?:src|href)="\/vowdiff\/assets\/([^"]+)"/g)].map(match => match[1]);
  if (!linked.some(name => name.endsWith('.js')) || linked.some(name => !names.includes(name)) || !names.every(name => assetName.test(name))) {
    throw new Error('dist 不是完整的 /vowdiff/ 生产构建。请先运行 npm run build。');
  }
  const contents = await Promise.all(names.map(name => readFile(join('dist', 'assets', name))));
  if (!names.some((name, index) => linked.includes(name) && name.endsWith('.js') && contents[index].includes(JSON.stringify(apiOrigin)))) {
    throw new Error('dist 使用的 API 地址与当前生产配置不一致，请重新运行 npm run build。');
  }
  const assets = names.map((name, position) => ({ name, sha256: hash(contents[position]) }));
  const previous = await requireObject(cos, indexKey);
  const directory = await mkdtemp(join(tmpdir(), 'vowdiff-release-'));
  await Promise.all([
    writeFile(join(directory, 'index.html'), next),
    writeFile(join(directory, 'previous-index.html'), previous),
  ]);
  await Promise.all(assets.map(({ name }, position) => stageAsset(cos, name, contents[position])));
  await Promise.all(assets.map(({ name, sha256 }) => verifyPublic('assets/' + name, sha256)));
  await writeFile(join(directory, 'release.json'), JSON.stringify({
    apiOrigin, assets, indexSha256: hash(next), previousSha256: hash(previous),
  }, null, 2));
  console.log('前端资源已就绪。发布目录 ' + directory);
  return directory;
}

async function releaseCheckPassword(config) {
  const password = config.VOWDIFF_RELEASE_CHECK_PASSWORD || (await readEnv('.env')).VOWDIFF_CLIENT_PASSWORD;
  if (!password) throw new Error('请设置 VOWDIFF_RELEASE_CHECK_PASSWORD 或本地 .env 的 VOWDIFF_CLIENT_PASSWORD，用于线上 API 验证。');
  return password;
}

async function verifyApi(apiOrigin, password) {
  const request = (path, options) => fetch(apiOrigin + '/api' + path, { signal: AbortSignal.timeout(12000), ...options });
  const login = await request('/session', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: site }, body: JSON.stringify({ password }),
  });
  if (!login.ok) throw new Error(`线上顾客身份登录失败，HTTP ${login.status}。`);
  const { token } = await login.json();
  const headers = { Authorization: 'Bearer ' + token, Origin: site };
  try {
    for (const path of ['/drive/entries', '/albums']) {
      const response = await request(path, { headers });
      if (!response.ok || response.headers.get('access-control-allow-origin') !== site || !Array.isArray(await response.json())) {
        throw new Error(`线上 API 未就绪 ${path}，HTTP ${response.status}。请检查后端发布结果。`);
      }
    }
  } finally {
    await request('/session', { method: 'DELETE', headers }).catch(() => {});
  }
}

async function publish(cos, directory, apiOrigin, password) {
  const manifest = JSON.parse(await readFile(join(directory, 'release.json'), 'utf8'));
  const next = await readFile(join(directory, 'index.html'));
  const previous = await readFile(join(directory, 'previous-index.html'));
  if (manifest.apiOrigin !== apiOrigin || hash(next) !== manifest.indexSha256 || hash(previous) !== manifest.previousSha256 ||
      !manifest.assets?.length || !manifest.assets.every(asset => assetName.test(asset.name) && /^[a-f0-9]{64}$/.test(asset.sha256))) {
    throw new Error('发布目录校验失败，请重新准备发布包。');
  }
  await Promise.all(manifest.assets.map(({ name, sha256 }) => verifyPublic('assets/' + name, sha256)));
  await verifyApi(apiOrigin, password);
  const current = hash(await requireObject(cos, indexKey));
  if (current !== manifest.indexSha256) {
    if (current !== manifest.previousSha256) throw new Error('线上入口在准备后已更新，请重新运行 release:prepare。');
    const status = await putObject(cos, indexKey, next, {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'public, max-age=0, must-revalidate',
    });
    if (status !== 200) throw new Error(`更新线上入口失败，HTTP ${status}。`);
    if (hash(await requireObject(cos, indexKey)) !== manifest.indexSha256) throw new Error('上海桶入口写入后校验失败。');
  }
  await verifyPublic('', manifest.indexSha256);
  console.log('线上入口已验证 ' + site + '/' + prefix + '#/drive');
}

try {
  const [action, directory] = process.argv.slice(2);
  if (action !== 'deploy' && action !== 'prepare' && !(action === 'publish' && directory)) {
    throw new Error('使用 npm run release 一键发布，或使用 release:prepare 和 release:publish 分段发布。');
  }
  const frontend = { ...await readEnv('.env.release.local'), ...process.env };
  const apiOrigin = productionApiOrigin();
  const cos = publisher(frontend);
  if (action === 'prepare') await prepare(cos, apiOrigin);
  else {
    const password = await releaseCheckPassword(frontend);
    const releaseDirectory = action === 'publish' ? resolve(directory) : await prepare(cos, apiOrigin);
    await publish(cos, releaseDirectory, apiOrigin, password);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
