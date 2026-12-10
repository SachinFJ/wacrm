import { createHmac } from 'node:crypto';
import { Resolver } from 'node:dns/promises';
import { request } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { credentials, encrypt, db, log, now, sha256, uid } from './store';

const blocked = new BlockList();
for (const [address, prefix] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) blocked.addSubnet(address, prefix);

export function callbackAddress(value: string) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || url.port || url.search ||
      isIP(url.hostname) || !url.hostname.includes('.') || url.hostname.endsWith('.')) {
    throw new Error('Enter a public HTTPS callback URL without credentials or a query string.');
  }
  return url;
}

export interface CallbackJob {
  configId: string;
  body: string;
}

export function enqueueCallback(project: string, event: 'message.inbound' | 'message.status' | 'otp.verified', data: object) {
  const config = credentials(project);
  if (!config.callbackUrl || !config.callbackSecret) return;
  const id = uid();
  const body = JSON.stringify({ id, projectId: project, event, time: now(), data });
  const job: CallbackJob = { configId: sha256(config.callbackUrl + config.callbackSecret), body };
  db.prepare("INSERT INTO jobs(id,project,kind,data,due,priority) VALUES(?,?,'callback',?,?,40)")
    .run(id, project, encrypt(JSON.stringify(job)), Date.now());
}

async function postCallback(url: URL, body: string, secret: string) {
  const resolver = new Resolver({ timeout: 2400, tries: 1 });
  const addresses = await resolver.resolve4(url.hostname);
  if (!addresses.length || addresses.some(address => blocked.check(address))) {
    throw new Error('The callback host must resolve to a public IPv4 address.');
  }
  const timestamp = Math.floor(Date.now() / 1000).toString();
  const signature = createHmac('sha256', secret).update(timestamp + '.' + body).digest('hex');
  return new Promise<number>((resolve, reject) => {
    const connection = request(url, {
      method: 'POST', family: 4, agent: false,
      lookup: (_hostname, _options, callback) => callback(null, addresses[0], 4),
      signal: AbortSignal.timeout(6500),
      headers: {
        'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body),
        'X-RelayDesk-Timestamp': timestamp, 'X-RelayDesk-Signature': 'sha256=' + signature,
      },
    }, response => {
      resolve(response.statusCode || 500);
      response.destroy();
    });
    connection.on('error', reject);
    connection.end(body);
  });
}

export async function deliverCallback(project: string, id: string, attempts: number, job: CallbackJob) {
  const config = credentials(project);
  const remove = () => db.prepare('DELETE FROM jobs WHERE id=?').run(id);
  if (!config.callbackUrl || !config.callbackSecret || job.configId !== sha256(config.callbackUrl + config.callbackSecret)) {
    remove();
    return;
  }
  const status = await postCallback(callbackAddress(config.callbackUrl), job.body, config.callbackSecret).catch(() => 0);
  if (status >= 200 && status < 300) {
    remove();
    return;
  }
  if ((!status || status === 429 || status >= 500) && attempts < 5) {
    db.prepare("UPDATE jobs SET state='pending',started_at=NULL,due=? WHERE id=?")
      .run(Date.now() + 30_000 * 2 ** (attempts - 1), id);
    return;
  }
  remove();
  log(project, 'Integration callback failed', id + (status ? ' · HTTP ' + status : ' · connection or DNS error'), 'warning');
}
