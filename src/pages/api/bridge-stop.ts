import type { APIRoute } from 'astro';
import { stopBridge } from '../../lib/nodectl';

export const POST: APIRoute = async () => {
  try {
    const body = await stopBridge();
    const status = body.ok ? 200 : 409;
    return Response.json(body, { status });
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Stop failed';
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
};
