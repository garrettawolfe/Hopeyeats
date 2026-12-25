/**
 * Cloudflare Worker entry point. Logic lives in handlers.js (I/O) and lib.js
 * (pure booking rules).
 */

import { handleCron, handleFetch } from "./handlers.js";

export default {
  async fetch(request, env) {
    return handleFetch(request, env);
  },
  async scheduled(event, env, ctx) {
    ctx.waitUntil(handleCron(env, new Date(event.scheduledTime ?? Date.now())));
  },
};
