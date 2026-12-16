import type { APIRoute } from 'astro';
import { snapshot } from '../../lib/nodectl';

export const GET: APIRoute = async () => {
  const body = await snapshot();
  return new Response(JSON.stringify(body), {
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
    },
  });
};
