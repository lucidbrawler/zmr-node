import type { APIRoute } from 'astro';
import {
  createWallet,
  importWallet,
  lockWallet,
  newShieldedAddress,
  newTransparentAddress,
  refreshWallet,
  rescanWallet,
  sendWallet,
  shieldWallet,
  showViewingKey,
  sweepWallet,
  unlockWallet,
  walletSnapshot,
} from '../../lib/walletctl';

function sameOrigin(request: Request): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  return origin === 'http://127.0.0.1:4373' || origin === 'http://localhost:4373';
}

export const GET: APIRoute = async () => {
  return Response.json(walletSnapshot());
};

export const POST: APIRoute = async ({ request }) => {
  if (!sameOrigin(request)) {
    return Response.json({ ok: false, error: 'Rejected.' }, { status: 403 });
  }
  const contentType = request.headers.get('content-type') || '';
  if (!contentType.includes('application/json')) {
    return Response.json({ ok: false, error: 'Rejected.' }, { status: 415 });
  }
  let payload: {
    action?: string;
    passphrase?: string;
    confirm?: string;
    phrase?: string;
    birthday?: string;
    address?: string;
    amount?: string;
    memo?: string;
    mode?: string;
  };
  try {
    payload = await request.json();
  } catch {
    return Response.json({ ok: false, error: 'Bad request.' }, { status: 400 });
  }
  try {
    if (payload.action === 'create') {
      return Response.json(await createWallet(String(payload.passphrase ?? ''), String(payload.confirm ?? '')));
    }
    if (payload.action === 'import') {
      return Response.json(
        await importWallet(
          String(payload.phrase ?? ''),
          String(payload.passphrase ?? ''),
          String(payload.confirm ?? ''),
          String(payload.birthday ?? ''),
        ),
      );
    }
    if (payload.action === 'unlock') return Response.json(await unlockWallet(String(payload.passphrase ?? '')));
    if (payload.action === 'lock') return Response.json(lockWallet());
    if (payload.action === 'refresh') return Response.json(await refreshWallet());
    if (payload.action === 'shield') return Response.json(await shieldWallet());
    if (payload.action === 'rescan') return Response.json(await rescanWallet(String(payload.birthday ?? '')));
    if (payload.action === 'new-shielded') return Response.json(await newShieldedAddress());
    if (payload.action === 'new-transparent') return Response.json(await newTransparentAddress());
    if (payload.action === 'viewing-key') {
      return Response.json(await showViewingKey(String(payload.mode ?? 'full')));
    }
    if (payload.action === 'sweep') return Response.json(await sweepWallet(String(payload.address ?? '')));
    if (payload.action === 'send') {
      return Response.json(
        await sendWallet(String(payload.address ?? ''), String(payload.amount ?? ''), String(payload.memo ?? '')),
      );
    }
    return Response.json({ ok: false, error: 'Unknown action.' }, { status: 400 });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Wallet request failed.';
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
};
