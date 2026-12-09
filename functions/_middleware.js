// Visit counter for a Cloudflare Pages site. Copy to functions/_middleware.js and copy visit-counter.js beside it as
// functions/_visit-counter.js, then set SITE below to the site's own domain.
// Project settings: VISIT_COUNTER_KEY (secret) and VISIT_COUNTER_URL.
import { withVisitCounter } from "./_visit-counter.js";

const SITE = "slayentertainment.co";

export async function onRequest(context) {
  const response = await context.next();
  return withVisitCounter(SITE, context.request, response, context.env, context);
}
