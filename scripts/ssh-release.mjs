import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import ssh2 from 'ssh2';

const { Client } = ssh2;
const windowsRoot = 'C:\\ProgramData\\VowDiff';
const lockMarker = 'VOWDIFF_SSH_RELEASE_LOCKED';
const lockScript = String.raw`$ErrorActionPreference = 'Stop'
$root = 'C:\ProgramData\VowDiff'
if (!(Test-Path -LiteralPath (Join-Path $root '.env') -PathType Leaf)) { throw 'VowDiff environment file is missing.' }
Get-ScheduledTask -TaskName 'VowDiff-API' | Out-Null
$releases = Join-Path $root 'releases'
New-Item -ItemType Directory -Path $releases -Force | Out-Null
try {
  $lock = [IO.File]::Open((Join-Path $releases 'publish.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
} catch {
  [Console]::Error.WriteLine($_.Exception.Message)
  exit 1
}
try {
  $releaseSignal = [Threading.EventWaitHandle]::new($false, 'ManualReset', '@@RELEASE_SIGNAL@@')
  try {
    [Console]::WriteLine('VOWDIFF_SSH_RELEASE_LOCKED')
    if (!$releaseSignal.WaitOne(600000)) { throw 'VowDiff release lock expired.' }
  } finally {
    $releaseSignal.Dispose()
  }
} finally {
  $lock.Dispose()
}`;

async function connect(config) {
  const host = config.VOWDIFF_SSH_HOST?.trim();
  const username = config.VOWDIFF_SSH_USER?.trim();
  const port = Number(config.VOWDIFF_SSH_PORT || '22');
  const fingerprint = config.VOWDIFF_SSH_HOST_FINGERPRINT?.trim();
  const password = config.VOWDIFF_SSH_PASSWORD;
  const keyFile = config.VOWDIFF_SSH_PRIVATE_KEY_FILE?.trim();
  if (!host || !username || !Number.isInteger(port) || port < 1 || port > 65535 ||
      !/^SHA256:[A-Za-z0-9+/]{43}=?$/.test(fingerprint ?? '')) {
    throw new Error('请在 .env.release.ssh.local 中配置有效的服务器地址、SSH 用户和 SHA256 主机指纹。');
  }
  if (Boolean(password) === Boolean(keyFile)) {
    throw new Error('请在 .env.release.ssh.local 中选择密码或私钥文件其中一种 SSH 登录方式。');
  }

  const auth = keyFile
    ? { privateKey: await readFile(keyFile), passphrase: config.VOWDIFF_SSH_KEY_PASSPHRASE }
    : { password };
  const expected = Buffer.from(fingerprint.slice(7), 'base64');
  const client = new Client();
  try {
    await new Promise((resolve, reject) => {
      client.once('ready', resolve);
      client.on('error', reject);
      client.once('close', () => reject(new Error('SSH 连接已关闭。')));
      client.connect({
        host, port, username, ...auth,
        algorithms: { serverHostKey: ['ssh-ed25519'] },
        hostHash: 'sha256',
        hostVerifier(digest) {
          const actual = Buffer.from(digest, 'hex');
          return actual.length === expected.length && timingSafeEqual(actual, expected);
        },
        readyTimeout: 15000, keepaliveInterval: 5000, keepaliveCountMax: 3,
      });
    });
    return client;
  } catch (error) {
    client.destroy();
    throw new Error('连接发布服务器失败。' + error.message);
  }
}

function openPowerShell(client, source) {
  const preamble = "$ProgressPreference = 'SilentlyContinue'\n[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n";
  const encoded = Buffer.from(preamble + source, 'utf16le').toString('base64');
  const command = 'powershell.exe -NoLogo -NoProfile -NonInteractive -EncodedCommand ' + encoded;
  return new Promise((resolve, reject) => {
    client.exec(command, (error, stream) => error ? reject(error) : resolve(stream));
  });
}

function waitForLock(stream) {
  let held = false;
  const ready = new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    const deadline = setTimeout(() => reject(new Error('等待服务器发布锁超时。')), 15000);
    stream.on('data', chunk => {
      output += chunk;
      if (!held && output.includes(lockMarker)) {
        held = true;
        clearTimeout(deadline);
        resolve();
      }
    });
    stream.stderr.on('data', chunk => { errors += chunk; });
    stream.on('error', error => {
      held = false;
      clearTimeout(deadline);
      reject(error);
    });
    stream.once('close', () => {
      held = false;
      clearTimeout(deadline);
      reject(new Error('服务器发布锁不可用。' + errors.trim()));
    });
  });
  return ready.then(() => () => {
    if (!held || !stream.writable) throw new Error('服务器发布连接已中断。');
  });
}

async function execute(client, source, timeoutMs = 200000) {
  const stream = await openPowerShell(client, source);
  return new Promise((resolve, reject) => {
    let output = '';
    let errors = '';
    const timeout = setTimeout(() => {
      stream.close();
      reject(new Error('后端发布未在限时内返回结果。'));
    }, timeoutMs);
    stream.on('data', chunk => { output += chunk; });
    stream.stderr.on('data', chunk => { errors += chunk; });
    stream.on('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    stream.once('close', code => {
      clearTimeout(timeout);
      if (code === 0) resolve(output.trim());
      else reject(new Error('后端发布失败，退出码 ' + code + '\n' + (errors || output).trim()));
    });
    stream.end();
  });
}

function sftpCall(sftp, method, ...args) {
  return new Promise((resolve, reject) => {
    sftp[method](...args, (error, value) => error ? reject(error) : resolve(value));
  });
}

async function installBackend(client, { directory, id }, requireLock) {
  if (!/^[0-9a-f-]{36}$/.test(id)) throw new Error('发布标识无效。');
  const source = join(directory, 'install-backend.ps1');
  const digest = createHash('sha256').update(await readFile(source)).digest('hex');
  const target = windowsRoot + '\\releases\\' + id;
  await execute(client, [
    "$ErrorActionPreference = 'Stop'",
    "New-Item -ItemType Directory -Path '" + target + "' -Force | Out-Null",
  ].join('\n'));

  const sftp = await new Promise((resolve, reject) => {
    client.sftp((error, session) => error ? reject(error) : resolve(session));
  });
  try {
    const current = await sftpCall(sftp, 'realpath', '.');
    const remote = (current.startsWith('/') ? '/' : '') + target.replaceAll('\\', '/') + '/install-backend.ps1.part';
    await sftpCall(sftp, 'fastPut', source, remote);
  } finally {
    sftp.end();
  }

  requireLock();
  const result = await execute(client, [
    "$ErrorActionPreference = 'Stop'",
    "$stage = '" + target + "'",
    "$pending = Join-Path $stage 'install-backend.ps1.part'",
    "$installer = Join-Path $stage 'install-backend.ps1'",
    "if ((Get-FileHash -LiteralPath $pending -Algorithm SHA256).Hash -ne '" + digest + "') { throw 'Installer checksum mismatch.' }",
    "Move-Item -LiteralPath $pending -Destination $installer -Force",
    '& $installer',
  ].join('\n'));
  const success = 'VOWDIFF_RELEASE_OK ' + id;
  if (!result.split(/\r?\n/).some(line => line === success || line.startsWith(success + ' '))) {
    throw new Error('后端脚本未返回当前发布批次的成功标识。\n' + result);
  }
  console.log(result);
}

export async function withReleaseServer(config, run) {
  const client = await connect(config);
  const signal = 'Global\\VowDiffRelease-' + randomUUID();
  try {
    const lock = await openPowerShell(client, lockScript.replace('@@RELEASE_SIGNAL@@', signal));
    const closed = new Promise(resolve => lock.once('close', resolve));
    const requireLock = await waitForLock(lock);
    console.log('SSH 主机指纹验证通过，已获得服务器发布锁。');
    try {
      return await run({
        requireLock,
        install: release => {
          requireLock();
          return installBackend(client, release, requireLock);
        },
      });
    } finally {
      // Windows OpenSSH can leave remote stdin open after disconnecting.
      try {
        await execute(client, [
          "$ErrorActionPreference = 'Stop'",
          "$signal = [Threading.EventWaitHandle]::OpenExisting('" + signal + "')",
          'try { [void]$signal.Set() } finally { $signal.Dispose() }',
        ].join('\n'), 5000);
        if (await Promise.race([closed, delay(3000, undefined, { ref: false })]) !== 0) {
          throw new Error('服务器未确认发布锁已释放。');
        }
      } catch (error) {
        console.warn('释放服务器发布锁时出错。' + error.message);
      }
    }
  } finally {
    client.destroy();
  }
}
