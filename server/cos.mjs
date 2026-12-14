import { createHash, createHmac } from 'node:crypto';
import { request } from 'node:https';

const sha1 = value => createHash('sha1').update(value).digest('hex');
const hmac = (secret, value) => createHmac('sha1', secret).update(value).digest('hex');
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, character =>
  '%' + character.charCodeAt(0).toString(16).toUpperCase());

export function createCosClient({ bucket, region, secretId, secretKey, prefix }) {
  if (!/^[a-z0-9-]+-\d+$/.test(bucket) || !/^[a-z0-9-]+$/.test(region) ||
      !secretId || !secretKey || !prefix?.endsWith('/')) {
    throw new Error('Missing or invalid COS configuration');
  }
  const hostname = bucket + '.cos.' + region + '.myqcloud.com';

  function objectPath(key) {
    const segments = key.split('/');
    if (!key.startsWith(prefix) || segments.some(part => !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part))) {
      throw new Error('Invalid COS object key');
    }
    return '/' + segments.join('/');
  }

  const canonical = (values, names) => names.map(name => name + '=' + encode(values[name])).join('&');

  function authorize(method, path, signed, seconds = 300, params = {}) {
    const headerNames = Object.keys(signed).sort();
    const paramNames = Object.keys(params).sort();
    const now = Math.floor(Date.now() / 1000);
    const time = (now - 90) + ';' + (now + seconds);
    const digest = sha1([method.toLowerCase(), path, canonical(params, paramNames), canonical(signed, headerNames), ''].join('\n'));
    const signature = hmac(hmac(secretKey, time), ['sha1', time, digest, ''].join('\n'));
    return [
      'q-sign-algorithm=sha1', 'q-ak=' + secretId,
      'q-sign-time=' + time, 'q-key-time=' + time,
      'q-header-list=' + headerNames.join(';'), 'q-url-param-list=' + paramNames.join(';'),
      'q-signature=' + signature,
    ].join('&');
  }

  function object(method, key, { headers = {}, body, stream } = {}) {
    const path = objectPath(key);
    const signed = { ...headers, host: hostname };
    if (body) {
      signed['content-length'] = String(body.length);
      signed['content-md5'] = createHash('md5').update(body).digest('base64');
    }
    const authorization = authorize(method, path, signed);

    return new Promise((resolve, reject) => {
      const outgoing = request({ hostname, method, path, headers: { ...signed, Authorization: authorization } }, resolve);
      let responseDeadline;
      const waitForResponse = () => {
        responseDeadline = setTimeout(() => outgoing.destroy(new Error('COS response timed out')), 25000);
      };
      if (stream) outgoing.once('finish', waitForResponse);
      else waitForResponse();
      outgoing.once('response', () => clearTimeout(responseDeadline));
      outgoing.once('close', () => clearTimeout(responseDeadline));
      outgoing.setTimeout(stream ? 90000 : 30000, () => outgoing.destroy(new Error('COS connection stalled')));
      outgoing.on('error', reject);
      if (stream) {
        const fail = error => outgoing.destroy(error);
        const detach = () => {
          stream.unpipe(outgoing);
          stream.removeListener('error', fail);
          outgoing.removeListener('finish', waitForResponse);
        };
        stream.once('error', fail);
        outgoing.once('response', detach);
        outgoing.once('close', detach);
        if (stream.destroyed) fail(new Error('Upload connection closed'));
        else stream.pipe(outgoing);
      } else {
        outgoing.end(body);
      }
    });
  }

  object.signedRead = (key, params = {}) => {
    const path = objectPath(key);
    const query = new URLSearchParams(authorize('GET', path, { host: hostname }, 120, params));
    for (const [name, value] of Object.entries(params)) query.set(name, value);
    return 'https://' + hostname + path + '?' + query;
  };
  return object;
}
