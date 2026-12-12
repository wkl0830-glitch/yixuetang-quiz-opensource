import { createD1Adapter } from "../core/db-adapter.js";
import { handleRequest } from "../core/router.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/") && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    const db = createD1Adapter(env.DB);
    return handleRequest(request, env, db);
  },
};
