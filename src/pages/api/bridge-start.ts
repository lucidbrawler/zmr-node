import type { APIRoute } from 'astro';
import { startBridge } from '../../lib/nodectl';

export const POST: APIRoute = async () => {
  try {
    const body = await startBridge();
    return Response.json(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Start failed';
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
};
