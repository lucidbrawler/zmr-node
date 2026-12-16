import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { createHashReader } from './hashrate';
import { appRoot, dataRoot } from './roots';

const APP = appRoot();
const HOME = dataRoot();
const BIN = path.join(APP, 'vendor', 'zecnerod');
const CONFIG = path.join(HOME, 'config', 'zecnerod.toml');
const BRIDGE_BIN = path.join(APP, 'vendor', 'zecnero-bridge');
const BRIDGE_CONFIG = path.join(HOME, 'config', 'zecnero-bridge.toml');
const DATA = path.join(HOME, 'data');
const PIDFILE = path.join(DATA, 'zecnerod.pid');
const BRIDGE_PIDFILE = path.join(DATA, 'bridge.pid');
const LOG = path.join(DATA, 'node.log');
const BRIDGE_LOG = path.join(DATA, 'bridge.log');
const COOKIE = path.join(DATA, '.cookie');
const RPC = 'http://127.0.0.1:8732/';

const GENESIS = 'a958c0b223f80f8569abce5693a21f5c38ab5143bc49e169c8a1443ed6ee0195';

type RpcOk<T> = { result: T; error?: undefined };
type RpcErr = { result?: undefined; error?: { message?: string } };

function readPidFile(file: string): number | null {
  try {
    const n = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

function readPid(): number | null {
  return readPidFile(PIDFILE);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function rpc<T>(method: string, params: unknown[] = []): Promise<T> {
  const cookie = fs.readFileSync(COOKIE, 'utf8').trim();
  const res = await fetch(RPC, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Basic ${Buffer.from(cookie).toString('base64')}`,
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 401) throw new Error('The node rejected the RPC cookie.');
  const body = (await res.json()) as RpcOk<T> | RpcErr;
  if (body.error) throw new Error(body.error.message || 'RPC error');
  return body.result as T;
}

async function rpcUp(): Promise<boolean> {
  try {
    await rpc('getblockcount');
    return true;
  } catch {
    return false;
  }
}

function tail(file: string, lines: number): string[] {
  try {
    const stat = fs.statSync(file);
    if (stat.size === 0) return [];
    const len = Math.min(stat.size, 64 * 1024);
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buf, 0, len, stat.size - len);
    } finally {
      fs.closeSync(fd);
    }
    return buf
      .toString('utf8')
      .split('\n')
      .map((line) => line.replace(/\u001b\[[0-9;]*m/g, '').slice(0, 280))
      .filter((line) => line.length > 0)
      .slice(-lines);
  } catch {
    return [];
  }
}

type ChainInfo = {
  chain?: string;
  blocks?: number;
  headers?: number;
  bestblockhash?: string;
  difficulty?: number;
  verificationprogress?: number;
  size_on_disk?: number;
  estimatedheight?: number;
  pruned?: boolean;
  consensus?: { chaintip?: string; nextblock?: string };
};

type Info = {
  subversion?: string;
  protocolversion?: number;
  connections?: number;
  testnet?: boolean;
  build?: string;
};

type Peer = {
  addr?: string;
  inbound?: boolean;
  subver?: string;
  version?: number;
  connection_state?: string;
  banscore?: number;
};

export type Miner = {
  ip: string;
  where: string;
};

function ss(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    execFile('ss', args, { timeout: 2000 }, (err, stdout) => {
      resolve(err ? '' : String(stdout));
    });
  });
}

function shareDifficulty(): number {
  try {
    const match = fs.readFileSync(BRIDGE_CONFIG, 'utf8').match(/^\s*share_difficulty\s*=\s*(\d+)/m);
    const n = match ? Number(match[1]) : 200_000;
    return Number.isFinite(n) && n > 0 ? n : 200_000;
  } catch {
    return 200_000;
  }
}

const hashReader = createHashReader(BRIDGE_LOG, shareDifficulty);

function peerIp(field: string): string {
  if (field.startsWith('[')) {
    const end = field.indexOf(']');
    return end > 1 ? field.slice(1, end) : '';
  }
  const cut = field.lastIndexOf(':');
  return cut > 0 ? field.slice(0, cut) : '';
}

function minerWhere(ip: string): string {
  if (ip === '127.0.0.1' || ip === '::1') return 'this computer';
  const tailscale = /^100\.(\d+)\./.exec(ip);
  if (tailscale) {
    const second = Number(tailscale[1]);
    if (second >= 64 && second <= 127) return 'Tailscale';
  }
  if (
    ip.startsWith('192.168.') ||
    ip.startsWith('10.') ||
    /^172\.(1[6-9]|2\d|3[0-1])\./.test(ip)
  ) {
    return 'LAN';
  }
  return 'remote';
}

/** Live stratum sessions on the bridge port. One TCP connection is one miner. */
export async function minerSnapshot(): Promise<{
  count: number;
  listening: boolean;
  miners: Miner[];
}> {
  const [established, listening] = await Promise.all([
    ss(['-Htn', 'state', 'established', 'sport', '=', ':3333']),
    ss(['-Hltn', 'sport', '=', ':3333']),
  ]);
  const miners = established
    .split('\n')
    .map((line) => line.trim().split(/\s+/))
    .map((parts) => peerIp(parts[parts.length - 1] ?? ''))
    .filter((ip) => ip.length > 0)
    .map((ip) => ({ ip, where: minerWhere(ip) }));
  return {
    count: miners.length,
    listening: listening.trim().length > 0,
    miners,
  };
}

export async function snapshot() {
  const pid = readPid();
  const running = pid !== null && alive(pid);
  const mining = await minerSnapshot();
  const hash = hashReader.read();
  const base = {
    pid: running ? pid : null,
    running,
    genesisExpected: GENESIS,
    log: tail(LOG, 40),
    minerCount: mining.count,
    bridgeListening: mining.listening,
    miners: mining.miners,
    hashrate: hash.hashrate,
    workers: hash.workers,
    blockHits: hash.blockHits,
    dataDir: DATA,
  };

  try {
    const [chain, info, genesis, peers] = await Promise.all([
      rpc<ChainInfo>('getblockchaininfo'),
      rpc<Info>('getinfo'),
      rpc<string>('getblockhash', [0]),
      rpc<Peer[]>('getpeerinfo'),
    ]);
    const blocks = chain.blocks ?? 0;
    const estimated = chain.estimatedheight ?? blocks;
    const progress =
      estimated > 0 ? Math.min(1, blocks / estimated) : (chain.verificationprogress ?? 0);
    const atTip = estimated > 0 && blocks + 2 >= estimated;
    return {
      ...base,
      running: true,
      rpc: true as const,
      phase: atTip ? 'tip' : 'syncing',
      version: info.subversion ?? info.build ?? 'zecnerod',
      protocol: info.protocolversion ?? null,
      testnet: info.testnet === true,
      chain: chain.chain ?? 'main',
      blocks,
      headers: chain.headers ?? blocks,
      estimated,
      progress,
      difficulty: chain.difficulty ?? null,
      bestblockhash: chain.bestblockhash ?? '',
      sizeOnDisk: chain.size_on_disk ?? 0,
      genesis,
      genesisOk: genesis === GENESIS,
      nu2: chain.consensus?.chaintip === '03524d5a',
      connections: info.connections ?? peers.length,
      peers: peers.slice(0, 40).map((peer) => ({
        addr: peer.addr ?? '',
        inbound: peer.inbound === true,
        subver: peer.subver ?? '',
        version: peer.version ?? null,
        state: peer.connection_state ?? '',
        banscore: peer.banscore ?? 0,
      })),
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'RPC unavailable';
    return {
      ...base,
      rpc: false as const,
      phase: running ? 'starting' : 'stopped',
      error: running ? message : null,
    };
  }
}

function materialize(name: string, dest: string) {
  if (fs.existsSync(dest)) return;
  const template = path.join(APP, 'config', name);
  if (!fs.existsSync(template)) return;
  const text = fs.readFileSync(template, 'utf8').replaceAll('@DATA@', DATA);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, text, { mode: 0o600 });
}

function ensureLayout() {
  fs.mkdirSync(DATA, { recursive: true });
  materialize('zecnerod.toml', CONFIG);
  materialize('zecnero-bridge.toml', BRIDGE_CONFIG);
}

export async function startNode() {
  ensureLayout();
  if (!fs.existsSync(BIN)) throw new Error('This app does not include zecnerod.');
  if (!fs.existsSync(CONFIG)) throw new Error('The node config is missing.');
  if (await rpcUp()) {
    const pid = readPid();
    return { ok: true, already: true, pid: pid && alive(pid) ? pid : null };
  }
  const existing = readPid();
  if (existing && alive(existing)) {
    return { ok: true, already: true, pid: existing, phase: 'starting' };
  }
  fs.mkdirSync(DATA, { recursive: true });
  const logFd = fs.openSync(LOG, 'a');
  const child = spawn(BIN, ['-c', CONFIG, 'start'], {
    cwd: HOME,
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);
  if (!child.pid) throw new Error('zecnerod did not start.');
  fs.writeFileSync(PIDFILE, String(child.pid));
  return { ok: true, already: false, pid: child.pid };
}

export async function stopNode() {
  // Mainnet rejects the RPC "stop" method. SIGTERM lets the database flush.
  const pid = readPid();
  if (pid && alive(pid)) {
    process.kill(pid, 'SIGTERM');
    return { ok: true, via: 'SIGTERM' };
  }
  return { ok: false, error: 'The node is not running.' };
}

function listenerPid(port: number): Promise<number | null> {
  return new Promise((resolve) => {
    execFile('ss', ['-Hltnp', 'sport', '=', `:${port}`], { timeout: 2000 }, (err, stdout) => {
      if (err) {
        resolve(null);
        return;
      }
      const match = String(stdout).match(/pid=(\d+)/);
      resolve(match ? Number(match[1]) : null);
    });
  });
}

function bridgePid(): number | null {
  const recorded = readPidFile(BRIDGE_PIDFILE);
  return recorded && alive(recorded) ? recorded : null;
}

export async function startBridge() {
  ensureLayout();
  if (!fs.existsSync(BRIDGE_BIN)) throw new Error('This app does not include the bridge.');
  if (!fs.existsSync(BRIDGE_CONFIG)) throw new Error('The bridge config is missing.');
  if ((await minerSnapshot()).listening) {
    return { ok: true, already: true, pid: bridgePid() };
  }
  const existing = bridgePid();
  if (existing) return { ok: true, already: true, pid: existing };
  if (!(await rpcUp())) {
    throw new Error('Start the node first. The bridge uses the node RPC.');
  }
  fs.mkdirSync(DATA, { recursive: true });
  const logFd = fs.openSync(BRIDGE_LOG, 'a');
  const child = spawn(BRIDGE_BIN, ['-c', BRIDGE_CONFIG], {
    cwd: HOME,
    detached: true,
    stdio: ['ignore', logFd, logFd],
  });
  child.unref();
  fs.closeSync(logFd);
  if (!child.pid) throw new Error('zecnero-bridge did not start.');
  fs.writeFileSync(BRIDGE_PIDFILE, String(child.pid));
  for (let i = 0; i < 20; i++) {
    await delay(250);
    if ((await minerSnapshot()).listening) {
      return { ok: true, already: false, pid: child.pid };
    }
    if (!alive(child.pid)) break;
  }
  const last = tail(BRIDGE_LOG, 3).at(-1);
  throw new Error(last || 'zecnero-bridge did not listen on port 3333.');
}

export async function stopBridge() {
  const recorded = bridgePid();
  const pid = recorded ?? (await listenerPid(3333));
  if (pid && alive(pid)) {
    process.kill(pid, 'SIGTERM');
    return { ok: true, via: 'SIGTERM' };
  }
  return { ok: false, error: 'The bridge is not running.' };
}
