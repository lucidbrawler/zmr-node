import { defineConfig } from 'astro/config';
import node from '@astrojs/node';

// Local control panel only. The node RPC is also loopback-only.
export default defineConfig({
  output: 'server',
  adapter: node({ mode: 'standalone' }),
  security: {
    // With an empty allow list Astro throws away the Host header and treats
    // every request as http://localhost (no port). The Start button then
    // fails its own origin check and the node never launches.
    allowedDomains: [
      { hostname: '127.0.0.1', port: '4373' },
      { hostname: 'localhost', port: '4373' },
    ],
  },
  server: {
    host: '127.0.0.1',
    port: 4373,
  },
  vite: {
    server: {
      host: '127.0.0.1',
      port: 4373,
      strictPort: true,
    },
  },
});
