import type { APIRoute } from 'astro';
import { startNode } from '../../lib/nodectl';

export const POST: APIRoute = async () => {
  try {
    const body = await startNode();
    return Response.json(body);
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Start failed';
    return Response.json({ ok: false, error: message }, { status: 500 });
  }
};
