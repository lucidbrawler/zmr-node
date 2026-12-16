import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { appRoot, dataRoot } from './roots';

const APP = appRoot();
const HOME = dataRoot();
const BIN_CANDIDATES = [
  path.join(APP, 'vendor', 'zecnero-wallet'),
  path.join(process.env.HOME || '', 'Downloads', 'zecnero', 'zecnero-wallet'),
];
// This node's own wallet. The desktop wallet in ~/.local/share stays separate.
const WALLET_FILE = path.join(HOME, 'data', 'node-wallet', 'mainnet.wallet');
const COOKIE = path.join(HOME, 'data', '.cookie');
const NODE_CONFIG = path.join(HOME, 'config', 'zecnerod.toml');
const RPC = 'http://127.0.0.1:8732';

type RunResult = { code: number; stdout: string; stderr: string };

export type WalletView = {
  ok: boolean;
  locked: boolean;
  exists: boolean;
  error?: string | null;
  height?: string | null;
  spendable?: string | null;
  immature?: string | null;
  mustShield?: string | null;
  pending?: string | null;
  orchard?: string | null;
  total?: string | null;
  unified?: string | null;
  mining?: string | null;
  soloPaysThis?: boolean | null;
  scanned?: string | null;
  history?: HistoryRow[];
  book?: AddressRow[];
  sapling?: string | null;
  notice?: string | null;
  payoutNote?: string | null;
  seed?: string[] | null;
};

export type HistoryRow = {
  txid: string;
  height: string;
  sign: string;
  amount: string;
  fee: string | null;
  kind: string;
  to: string | null;
  memos: string[];
};

export type AddressRow = {
  address: string;
  kind: string;
  detail: string;
};

let secret: string | null = null;
let cache: WalletView | null = null;
let chain: Promise<unknown> = Promise.resolve();

function walletBin(): string {
  const found = BIN_CANDIDATES.find((file) => fs.existsSync(file));
  if (!found) {
    throw new Error('This app does not include zecnero-wallet.');
  }
  return found;
}

function queued<T>(fn: () => Promise<T>): Promise<T> {
  const run = chain.then(fn, fn);
  chain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function clean(text: string, extras: string[] = []): string {
  let out = text.replace(/\u001b\[[0-9;]*m/g, '').replace(/Wallet passphrase:\s*/g, '');
  const hidden = [secret, ...extras].filter((item): item is string => Boolean(item));
  hidden.sort((a, b) => b.length - a.length);
  for (const item of hidden) {
    if (out.includes(item)) out = out.split(item).join('***');
  }
  return out.trim().slice(0, 800);
}

function baseArgs(): string[] {
  return [
    '--network',
    'mainnet',
    '--wallet',
    WALLET_FILE,
    '--node',
    'own',
    '--rpc-url',
    RPC,
    '--cookie',
    COOKIE,
  ];
}

function run(args: string[], timeoutMs: number, extraEnv: Record<string, string> = {}): Promise<RunResult> {
  const passphrase = secret;
  if (!passphrase) return Promise.reject(new Error('Wallet is locked.'));
  const bin = walletBin();
  return new Promise((resolve, reject) => {
    const child = spawn(bin, [...baseArgs(), ...args], {
      env: { ...process.env, ZWALLET_PASSPHRASE: passphrase, ...extraEnv },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error('The wallet took too long. It may still be scanning blocks.'));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => {
      stdout += chunk;
      if (stdout.length > 200_000) stdout = stdout.slice(-200_000);
    });
    child.stderr.on('data', (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 20_000) stderr = stderr.slice(-20_000);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function command(args: string[], timeoutMs: number): Promise<string> {
  const result = await run(args, timeoutMs);
  if (result.code !== 0) {
    throw new Error(clean(result.stderr || result.stdout) || 'The wallet command failed.');
  }
  return result.stdout.replace(/Wallet passphrase:\s*/g, '').trim();
}

function field(text: string, label: string): string | null {
  const match = text.match(new RegExp(`^${label}:\\s*(.+)$`, 'm'));
  return match ? match[1].trim() : null;
}

function addressLine(text: string, pattern: RegExp): string | null {
  const lines = text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('Wallet passphrase'));
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (pattern.test(lines[i])) return lines[i];
  }
  return null;
}

function parseImportPhrase(raw: string): string[] {
  const words = raw
    .trim()
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((word) => word.length > 0);
  if (words.length !== 24) {
    throw new Error('Enter all 24 recovery words, in order.');
  }
  return words;
}

function parseBirthday(raw: string): string | null {
  const text = raw.trim();
  if (!text) return null;
  if (!/^\d+$/.test(text) || Number(text) < 1) {
    throw new Error('Birthday height must be a block number, or left empty to scan from block 1.');
  }
  return text;
}

function readSeed(stdout: string): string[] {
  const words: string[] = [];
  for (const match of stdout.matchAll(/(?:^|\s)(\d+)\.\s+([a-z]+)/g)) {
    const n = Number(match[1]);
    if (n !== words.length + 1 || n > 24) continue;
    words.push(match[2]);
  }
  if (words.length !== 24) {
    throw new Error('Could not read the new recovery words. Nothing was kept. Create the wallet again.');
  }
  return words;
}

function pointMinerAt(address: string): boolean {
  const text = fs.readFileSync(NODE_CONFIG, 'utf8');
  const line = `miner_address = "${address}"`;
  const next = /^(\s*miner_address\s*=\s*")[^"]*(")/m.test(text)
    ? text.replace(/^(\s*miner_address\s*=\s*")[^"]*(")/m, `$1${address}$2`)
    : text.replace(/^\[mining\]\s*$/m, `[mining]\n${line}`);
  if (next === text) return false;
  const tmp = `${NODE_CONFIG}.tmp`;
  fs.writeFileSync(tmp, next);
  fs.renameSync(tmp, NODE_CONFIG);
  return true;
}

function soloMinerAddress(): string | null {
  try {
    const match = fs.readFileSync(NODE_CONFIG, 'utf8').match(/^\s*miner_address\s*=\s*"([^"]+)"/m);
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function parseBalance(text: string): Partial<WalletView> {
  return {
    height: field(text, 'Height'),
    spendable: field(text, 'Spendable'),
    immature: field(text, 'Immature coinbase'),
    mustShield: field(text, 'Mined, must be shielded'),
    pending: field(text, 'Pending change'),
    orchard: field(text, 'Shielded \\(Orchard\\)'),
    sapling: field(text, 'Shielded \\(Sapling\\)'),
    total: field(text, 'Total'),
  };
}

function parseHistory(text: string): HistoryRow[] {
  const rows: HistoryRow[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('Wallet passphrase')) continue;
    const memo = line.match(/^memo:\s*(.*)$/);
    if (memo && rows.length > 0) {
      rows[rows.length - 1].memos.push(memo[1]);
      continue;
    }
    const match = line.match(/^(\S+)\s+(\S+)\s+([+-])(\S+)\s+ZMR(.*)$/);
    if (!match) continue;
    const rest = match[5];
    const fee = rest.match(/fee\s+(\S+)/);
    const to = rest.match(/\sto\s+(.+)$/);
    let kind = 'transparent';
    if (rest.includes('coinbase')) kind = 'mined';
    else if (rest.includes('shielded')) kind = 'shielded';
    rows.push({
      txid: match[1],
      height: match[2],
      sign: match[3],
      amount: match[4],
      fee: fee ? fee[1] : null,
      kind,
      to: to ? to[1] : null,
      memos: [],
    });
  }
  return rows;
}

function parseAddresses(text: string): AddressRow[] {
  const rows: AddressRow[] = [];
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('Wallet passphrase') || line.startsWith('A watch-only')) continue;
    const match = line.match(/^(\S+)\s+(\S+)\s*(.*)$/);
    if (!match) continue;
    rows.push({ address: match[1], kind: match[2], detail: match[3].trim() });
  }
  return rows;
}

async function collectSerial(): Promise<WalletView> {
  const balance = await command(['balance'], 180_000);
  const unified = addressLine(await command(['unified-address'], 60_000), /^nu1/);
  const mining = addressLine(await command(['receive'], 60_000), /^N1/);
  const history = parseHistory(await command(['history', '--limit', '30'], 60_000));
  const book = parseAddresses(await command(['addresses'], 60_000));
  const statusText = await command(['status'], 60_000);
  const scanned = statusText
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.startsWith('Wallet:')) ?? null;
  const solo = soloMinerAddress();
  return {
    ok: true,
    locked: false,
    exists: true,
    error: null,
    ...parseBalance(balance),
    unified,
    mining,
    soloPaysThis: unified !== null && solo !== null ? solo === unified : null,
    scanned,
    history,
    book,
    notice: null,
  };
}

function lockedView(error?: string | null): WalletView {
  return {
    ok: !error,
    locked: true,
    exists: fs.existsSync(WALLET_FILE),
    error: error ?? null,
    history: [],
    payoutNote: null,
    seed: null,
  };
}

export function walletSnapshot(): WalletView {
  if (!secret) return lockedView();
  return cache ?? { ok: true, locked: false, exists: true, history: [], notice: 'Unlock finished. Press Refresh to scan.' };
}

export function lockWallet(): WalletView {
  secret = null;
  cache = null;
  return lockedView();
}

export function unlockWallet(passphrase: string): Promise<WalletView> {
  if (!passphrase) return Promise.reject(new Error('Enter the wallet passphrase.'));
  if (!fs.existsSync(WALLET_FILE)) {
    return Promise.reject(new Error('This node has no wallet yet. Create one first.'));
  }
  walletBin();
  return queued(async () => {
    secret = passphrase;
    const status = await run(['status'], 60_000);
    if (status.code !== 0) {
      secret = null;
      cache = null;
      throw new Error(clean(status.stderr || status.stdout) || 'Could not open the wallet.');
    }
    try {
      cache = await collectSerial();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Scan failed.';
      cache = { ok: true, locked: false, exists: true, error: message, history: [] };
    }
    return cache;
  });
}

export function createWallet(passphrase: string, confirm: string): Promise<WalletView> {
  if (!passphrase || passphrase !== confirm) {
    return Promise.reject(new Error('The two passphrases do not match.'));
  }
  walletBin();
  return queued(async () => {
    if (fs.existsSync(WALLET_FILE)) {
      throw new Error('This node already has a wallet. Unlock it.');
    }
    fs.mkdirSync(path.dirname(WALLET_FILE), { recursive: true });
    secret = passphrase;
    const created = await run(['new'], 60_000);
    if (created.code !== 0) {
      secret = null;
      fs.rmSync(WALLET_FILE, { force: true });
      throw new Error(clean(created.stderr) || 'Could not create the wallet.');
    }
    let seed: string[];
    try {
      seed = readSeed(created.stdout);
    } catch (err) {
      secret = null;
      fs.rmSync(WALLET_FILE, { force: true });
      throw err;
    }
    let payoutNote: string | null = null;
    try {
      const unified = addressLine(await command(['unified-address'], 60_000), /^nu1/);
      if (unified && pointMinerAt(unified)) {
        payoutNote =
          'Restart the node so new blocks pay this wallet. Coins already mined stay on the previous address.';
      }
    } catch {
      payoutNote =
        'The wallet was created, but its address is not the node payout yet. Unlock it and check the address.';
    }
    try {
      cache = await collectSerial();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Scan failed.';
      cache = { ok: true, locked: false, exists: true, error: message, history: [] };
    }
    cache.payoutNote = payoutNote;
    cache.seed = null;
    return { ...cache, seed };
  });
}

export function importWallet(
  phrase: string,
  passphrase: string,
  confirm: string,
  birthdayRaw: string,
): Promise<WalletView> {
  if (!passphrase || passphrase !== confirm) {
    return Promise.reject(new Error('The two passphrases do not match.'));
  }
  const words = parseImportPhrase(phrase);
  const birthday = parseBirthday(birthdayRaw);
  walletBin();
  return queued(async () => {
    if (fs.existsSync(WALLET_FILE)) {
      throw new Error('This node already has a wallet. Unlock it.');
    }
    fs.mkdirSync(path.dirname(WALLET_FILE), { recursive: true });
    secret = passphrase;
    const args = birthday ? ['restore', '--birthday', birthday] : ['restore'];
    let restored;
    try {
      restored = await run(args, 180_000, { ZWALLET_SEED: words.join(' ') });
    } catch (err) {
      secret = null;
      fs.rmSync(WALLET_FILE, { force: true });
      throw err;
    }
    if (restored.code !== 0) {
      secret = null;
      fs.rmSync(WALLET_FILE, { force: true });
      throw new Error(
        clean(restored.stderr, [words.join(' '), ...words]) || 'Could not import that recovery phrase.',
      );
    }
    let payoutNote: string | null = null;
    try {
      const unified = addressLine(await command(['unified-address'], 60_000), /^nu1/);
      if (unified && pointMinerAt(unified)) {
        payoutNote =
          'Restart the node so new blocks pay this wallet. Coins already mined stay on the previous address.';
      }
    } catch {
      payoutNote =
        'The wallet was imported, but its address is not the node payout yet. Unlock it and check the address.';
    }
    try {
      cache = await collectSerial();
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Scan failed.';
      cache = { ok: true, locked: false, exists: true, error: message, history: [] };
    }
    cache.payoutNote = payoutNote;
    cache.seed = null;
    return cache;
  });
}

export function refreshWallet(): Promise<WalletView> {
  if (!secret) return Promise.reject(new Error('Wallet is locked.'));
  return queued(async () => {
    cache = await collectSerial();
    return cache;
  });
}

export function shieldWallet(): Promise<WalletView> {
  if (!secret) return Promise.reject(new Error('Wallet is locked.'));
  return queued(async () => {
    const out = await command(['shield', '--yes'], 180_000);
    cache = await collectSerial();
    cache.notice = clean(out).split('\n').filter(Boolean).slice(-3).join(' ');
    return cache;
  });
}

export function sendWallet(address: string, amount: string, memo = ''): Promise<WalletView> {
  if (!secret) return Promise.reject(new Error('Wallet is locked.'));
  const to = address.trim();
  const value = amount.trim();
  const note = memo.trim();
  if (!/^nu1[a-z0-9]{80,220}$/.test(to)) {
    return Promise.reject(new Error('Enter a mainnet unified address (nu1…).'));
  }
  if (!/^\d+(\.\d{1,8})?$/.test(value) || Number(value) <= 0) {
    return Promise.reject(new Error('Enter an amount in ZMR, up to 8 decimal places.'));
  }
  if (new TextEncoder().encode(note).length > 512) {
    return Promise.reject(new Error('The memo is longer than 512 bytes.'));
  }
  return queued(async () => {
    const args = ['send', to, value, '--from-shielded', '--yes'];
    if (note) args.push('--memo', note);
    const out = await command(args, 180_000);
    cache = await collectSerial();
    cache.notice = clean(out).split('\n').filter(Boolean).slice(-2).join(' ');
    return cache;
  });
}

export function rescanWallet(birthdayRaw: string): Promise<WalletView> {
  if (!secret) return Promise.reject(new Error('Wallet is locked.'));
  const birthday = parseBirthday(birthdayRaw);
  return queued(async () => {
    const args = birthday ? ['rescan', '--birthday', birthday] : ['rescan'];
    const out = await command(args, 180_000);
    cache = await collectSerial();
    cache.notice = clean(out) || 'Rescan finished.';
    return cache;
  });
}

export function newShieldedAddress(): Promise<WalletView> {
  if (!secret) return Promise.reject(new Error('Wallet is locked.'));
  return queued(async () => {
    const text = await command(['unified-address', '--new'], 60_000);
    const unified = addressLine(text, /^nu1/);
    cache = await collectSerial();
    if (unified && pointMinerAt(unified)) {
      cache.payoutNote =
        'Restart the node so new blocks pay this shielded address. The previous address still receives.';
    }
    cache.notice = 'New shielded address is ready.';
    return cache;
  });
}

export function newTransparentAddress(): Promise<WalletView> {
  if (!secret) return Promise.reject(new Error('Wallet is locked.'));
  return queued(async () => {
    await command(['receive', '--new'], 60_000);
    cache = await collectSerial();
    cache.notice = 'New transparent mining address is ready. Only block rewards can be paid to it.';
    return cache;
  });
}

export function sweepWallet(address: string): Promise<WalletView> {
  if (!secret) return Promise.reject(new Error('Wallet is locked.'));
  const to = address.trim();
  if (!/^nu1[a-z0-9]{80,220}$/.test(to)) {
    return Promise.reject(new Error('Enter a mainnet unified address (nu1…) to sweep into.'));
  }
  return queued(async () => {
    const out = await command(['sweep', to, '--yes'], 180_000);
    cache = await collectSerial();
    cache.notice = clean(out).split('\n').filter(Boolean).slice(-2).join(' ');
    return cache;
  });
}

export function showViewingKey(mode = 'full'): Promise<{ ok: true; key: string; warning: string }> {
  if (!secret) return Promise.reject(new Error('Wallet is locked.'));
  const incoming = mode === 'incoming';
  return queued(async () => {
    const result = await run(incoming ? ['viewing-key', '--incoming'] : ['viewing-key'], 60_000);
    if (result.code !== 0) {
      throw new Error(clean(result.stderr) || 'Could not export the viewing key.');
    }
    const key =
      result.stdout
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line.startsWith('nu'))
        .pop() || '';
    if (!key.startsWith('nu')) throw new Error('The wallet did not return a viewing key.');
    return {
      ok: true,
      key,
      warning: incoming
        ? 'This key shows incoming payments only. It cannot spend. Anyone who copies it can see deposits.'
        : 'This key shows every incoming and outgoing payment. It cannot spend. Anyone who copies it can see this wallet’s history.',
    };
  });
}

