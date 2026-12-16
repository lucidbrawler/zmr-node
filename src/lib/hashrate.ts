// Hash comes from accepted shares in the bridge log. The bridge has no stats port.
// One share is about share_difficulty hashes. The same login is one miner.

import fs from 'node:fs';

const WINDOW_MS = 10 * 60 * 1000;
const IDLE_MS = 3 * 60 * 1000;
const TAIL_BYTES = 8 * 1024 * 1024;

export type WorkerStat = {
  name: string;
  agent: string;
  hashrate: number | null;
  shares: number;
  lastShare: number | null;
  blocks: number;
  lastBlock: number | null;
};

export type BlockHit = {
  at: number;
  miner: string;
  status: 'submitted' | 'accepted' | 'rejected';
  height: number | null;
};

export type HashSnapshot = {
  hashrate: number | null;
  workers: WorkerStat[];
  blockHits: BlockHit[];
};

type Share = { t: number; miner: string };
type Login = { t: number; agent: string };
type Found = { n: number; at: number };

const STAMP = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d+Z)/;

function stampOf(line: string): number | null {
  const match = STAMP.exec(line);
  if (!match) return null;
  const t = Date.parse(match[1]);
  return Number.isFinite(t) ? t : null;
}

function field(line: string, key: string): string {
  const match = new RegExp(`${key}=(\\S+)`).exec(line);
  return match?.[1] ?? '';
}

function agentOf(line: string): string {
  return /agent=(.*?) session=/.exec(line)?.[1]?.trim() ?? '';
}

function heightOf(line: string): number | null {
  const match = /height=(\d+)/.exec(line);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isInteger(n) ? n : null;
}

function rate(shares: Share[], now: number, difficulty: number): number | null {
  if (shares.length < 2 || difficulty <= 0) return null;
  const last = shares[shares.length - 1].t;
  if (now - last > IDLE_MS) return 0;
  const span = Math.max(1, (last - shares[0].t) / 1000);
  return ((shares.length - 1) * difficulty) / span;
}

export function createHashReader(file: string, difficulty: () => number) {
  let offset = 0;
  let leftover = '';
  let skipPartial = false;
  const shares: Share[] = [];
  const logins = new Map<string, Login>();
  const blockHits: BlockHit[] = [];
  const found = new Map<string, Found>();

  function reset() {
    offset = 0;
    leftover = '';
    skipPartial = false;
    shares.length = 0;
    logins.clear();
    blockHits.length = 0;
    found.clear();
  }

  function remember(hit: BlockHit) {
    blockHits.push(hit);
    if (blockHits.length > 40) blockHits.splice(0, blockHits.length - 40);
  }

  function accept(hit: BlockHit) {
    if (hit.status === 'accepted') return;
    hit.status = 'accepted';
    const prev = found.get(hit.miner) ?? { n: 0, at: hit.at };
    prev.n += 1;
    prev.at = hit.at;
    found.set(hit.miner, prev);
  }

  function recentOpen(now: number, miner: string): BlockHit | undefined {
    for (let i = blockHits.length - 1; i >= 0; i -= 1) {
      const hit = blockHits[i];
      if (now - hit.at > 15_000) break;
      if (hit.status !== 'submitted') continue;
      if (!miner || !hit.miner || hit.miner === miner) return hit;
    }
    return undefined;
  }

  function parseLine(line: string) {
    const t = stampOf(line);
    if (t === null) return;
    const miner = field(line, 'miner');

    if (line.includes('share accepted') && miner) {
      shares.push({ t, miner });
      return;
    }
    if (line.includes('miner logged in') && miner) {
      logins.set(miner, { t, agent: agentOf(line) });
      return;
    }
    if (line.includes('submitting the block')) {
      remember({ at: t, miner, status: 'submitted', height: heightOf(line) });
      return;
    }
    if (line.includes('the node accepted the block')) {
      const open = recentOpen(t, miner);
      if (open) {
        if (miner) open.miner = miner;
        if (open.height === null) open.height = heightOf(line);
        accept(open);
      } else {
        const hit: BlockHit = { at: t, miner, status: 'submitted', height: heightOf(line) };
        remember(hit);
        accept(hit);
      }
      return;
    }
    if (
      line.includes('the node rejected the block') ||
      line.includes('the node did not take the block') ||
      line.includes('could not submit the block')
    ) {
      const open = recentOpen(t, miner);
      if (open) open.status = 'rejected';
      else remember({ at: t, miner, status: 'rejected', height: heightOf(line) });
    }
  }

  function ingest(text: string) {
    const parts = (leftover + text).split('\n');
    leftover = parts.pop() ?? '';
    for (const line of parts) {
      if (skipPartial) {
        skipPartial = false;
        continue;
      }
      parseLine(line);
    }
  }

  function pull() {
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      reset();
      return;
    }
    if (stat.size < offset) reset();
    if (offset === 0 && stat.size > TAIL_BYTES) {
      offset = stat.size - TAIL_BYTES;
      skipPartial = true;
    }
    if (stat.size === offset) return;
    const len = stat.size - offset;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(file, 'r');
    try {
      fs.readSync(fd, buf, 0, len, offset);
    } finally {
      fs.closeSync(fd);
    }
    offset = stat.size;
    ingest(buf.toString('utf8'));
  }

  function prune(now: number) {
    const cutoff = now - WINDOW_MS;
    let drop = 0;
    while (drop < shares.length && shares[drop].t < cutoff) drop += 1;
    if (drop > 0) shares.splice(0, drop);
  }

  function read(now = Date.now()): HashSnapshot {
    pull();
    prune(now);
    const shareDifficulty = difficulty();
    const names = new Set<string>();
    for (const share of shares) names.add(share.miner);
    for (const [name, login] of logins) {
      if (now - login.t <= WINDOW_MS) names.add(name);
    }

    const workers: WorkerStat[] = [];
    for (const name of names) {
      const mine = shares.filter((share) => share.miner === name);
      const blocks = found.get(name);
      workers.push({
        name,
        agent: logins.get(name)?.agent ?? '',
        hashrate: rate(mine, now, shareDifficulty),
        shares: mine.length,
        lastShare: mine.length ? mine[mine.length - 1].t : null,
        blocks: blocks?.n ?? 0,
        lastBlock: blocks?.at ?? null,
      });
    }
    workers.sort((a, b) => (b.hashrate ?? -1) - (a.hashrate ?? -1) || a.name.localeCompare(b.name));

    return {
      hashrate: rate(shares, now, shareDifficulty),
      workers,
      blockHits: blockHits.slice(-8).reverse(),
    };
  }

  return { read };
}
