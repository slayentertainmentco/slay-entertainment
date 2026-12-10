// COPY of ~/Projects/visit-counter/client/visit-counter.js (the master). Change it there, then run scripts/sync-copies.sh.
// Visit counter, the part that lives in each site. Copied into the site as one file; it has no dependencies.
//
// It runs on the site's own server after the page has been sent, so it adds nothing to the page, no script, no
// cookie and no request from the visitor's browser, and it can never slow a page down or break one: every
// failure is swallowed.
//
// Counted: a GET for an HTML page that answered 200, opened by a person's browser as a page (Sec-Fetch-Dest:
// document). Left out: bots, crawlers, link previews, uptime checks, scripts, prefetches and prerenders, and anyone
// who has opened the site once with ?vc=off (a cookie on that site only, so Nicola can leave her own visits out;
// ?vc=on undoes it).
//
// The site sends the counter: its own name, the page path (no query string), the host that linked to it, the
// country Cloudflare read from the connection, and a visitor hash. The hash is SHA-256 of the day, the shared key,
// the IP address and the user agent, cut to 16 characters. The day is part of it, so the same person gets a new,
// unrelated hash every day, and the IP and user agent never leave the site.
//
// Settings, on the site:
//   VISIT_COUNTER_KEY   secret, the same value as the counter's COUNTER_KEY
//   VISIT_COUNTER       service binding to the visit-counter Worker (sites on the same Cloudflare account), or
//   VISIT_COUNTER_URL   https://visit-counter.<subdomain>.workers.dev (sites on any other account)
//
// Use in a Worker:     return withVisitCounter("example.com", request, response, env, ctx);
// Use in Pages:        functions/_middleware.js, see pages-middleware.js

const BOT = /bot\b|bot\/|bots?[;) ]|crawl|spider|slurp|scrap|preview|monitor|uptime|pingdom|statuscake|lighthouse|pagespeed|headless|phantom|puppeteer|playwright|selenium|cypress|curl|wget|python|httpie|axios|node-fetch|undici|go-http|java\/|okhttp|libwww|apache-httpclient|guzzle|facebookexternalhit|facebookcatalog|meta-externalagent|whatsapp|telegram|discord|slack|skype|embedly|quora|pinterest|vkshare|bingpreview|yandex|baidu|duckduck|ahrefs|semrush|mj12|dotbot|petal|bytespider|gptbot|chatgpt|oai-searchbot|claude|anthropic|perplexity|ccbot|amazonbot|applebot|google-|googleother|feedfetcher|validator|checker|scanner|nuclei|zgrab|masscan|censys|shodan|expanse/i;

const DEFAULT_URL = "https://visit-counter.nicolakharvey.workers.dev";

export function shouldCount(request, response) {
  if (request.method !== "GET") return false;
  if (!response || response.status !== 200) return false;
  if (!(response.headers.get("content-type") || "").toLowerCase().includes("text/html")) return false;
  const h = request.headers;
  if ((h.get("sec-fetch-dest") || "").toLowerCase() !== "document") return false;
  const purpose = (h.get("sec-purpose") || h.get("purpose") || h.get("x-moz") || "").toLowerCase();
  if (purpose.includes("prefetch") || purpose.includes("prerender")) return false;
  const ua = h.get("user-agent") || "";
  if (ua.length < 20 || BOT.test(ua)) return false;
  if (/(?:^|;\s*)vc_off=1(?:;|$)/.test(h.get("cookie") || "")) return false;
  return true;
}

export function refHost(request, url) {
  const utm = url.searchParams.get("utm_source") || url.searchParams.get("ref");
  if (utm) return utm.toLowerCase().replace(/[^a-z0-9.-]/g, "").slice(0, 100) || "other";
  const r = request.headers.get("referer") || request.headers.get("referrer");
  if (!r) return "direct";
  let host;
  try { host = new URL(r).hostname.toLowerCase(); } catch { return "other"; }
  const bare = (s) => s.replace(/^www\./, "");
  if (bare(host) === bare(url.hostname.toLowerCase())) return "";   // a click inside the site, not a source
  return host;
}

export function brisbaneDay(t = Date.now()) {
  return new Date(t + 10 * 3600 * 1000).toISOString().slice(0, 10);
}

async function visitorHash(key, ip, ua, day) {
  const data = new TextEncoder().encode(day + "|" + key + "|" + ip + "|" + ua);
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(d.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function sendVisit(site, request, env) {
  try {
    const key = env.VISIT_COUNTER_KEY;
    if (typeof key !== "string" || key.length < 24) return;
    const url = new URL(request.url);
    const ip = request.headers.get("cf-connecting-ip") || "";
    const ua = request.headers.get("user-agent") || "";
    const body = JSON.stringify({
      site,
      path: redactPath(url.pathname),
      ref: refHost(request, url),
      country: (request.cf && request.cf.country) || "XX",
      v: await visitorHash(key, ip, ua, brisbaneDay())
    });
    const init = { method: "POST", headers: { "content-type": "application/json", "x-counter-key": key }, body };
    if (env.VISIT_COUNTER && typeof env.VISIT_COUNTER.fetch === "function") {
      await env.VISIT_COUNTER.fetch("https://visit-counter/v1/hit", init);
    } else {
      // The live counter unless the site names another. http only to this Mac (local checks).
      const base = typeof env.VISIT_COUNTER_URL === "string" && env.VISIT_COUNTER_URL ? env.VISIT_COUNTER_URL : DEFAULT_URL;
      if (/^(https:\/\/|http:\/\/(127\.0\.0\.1|localhost)[:/])/.test(base)) await fetch(base.replace(/\/+$/, "") + "/v1/hit", init);
    }
  } catch {
    // Counting must never cost a visitor anything.
  }
}

/// Count the visit if it should be counted, after the response has gone, and handle ?vc=off / ?vc=on.
/// Returns the response to send: the same one, or a copy carrying the opt-out cookie.
export function withVisitCounter(site, request, response, env, ctx) {
  try {
    const vc = new URL(request.url).searchParams.get("vc");
    if (vc === "off" || vc === "on") {
      const out = new Response(response.body, response);
      out.headers.append("set-cookie", vc === "off"
        ? "vc_off=1; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax"
        : "vc_off=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax");
      out.headers.set("cache-control", "no-store");
      return out;
    }
    // Nicola's own connections (OWNER_IPS, a secret list of addresses and IPv6 /64 prefixes): a visit from one is
    // not counted, and the device gets the same opt-out cookie as ?vc=off, so it stays out when it is somewhere else.
    if (isOwner(request.headers.get("cf-connecting-ip"), env && env.OWNER_IPS)) {
      const page = response.status === 200 && /text\/html/i.test(response.headers.get("content-type") || "");
      if (!page || /(?:^|;\s*)vc_off=1(?:;|$)/.test(request.headers.get("cookie") || "")) return response;
      const out = new Response(response.body, response);
      out.headers.append("set-cookie", "vc_off=1; Max-Age=31536000; Path=/; Secure; HttpOnly; SameSite=Lax");
      out.headers.set("cache-control", "private, no-store");
      return out;
    }
    // A preview or workers.dev address is not counted, unless it is the site's own public address.
    const host = new URL(request.url).hostname.toLowerCase();
    const preview = /\.(workers|pages)\.dev$/.test(host) && host !== site;
    if (!preview && shouldCount(request, response)) ctx.waitUntil(sendVisit(site, request, env));
  } catch {
    // never in the way
  }
  return response;
}

// True when ip is on the list: an exact address, or an IPv6 address inside a listed "prefix/64".
export function isOwner(ip, list) {
  if (typeof ip !== "string" || !ip || typeof list !== "string" || !list) return false;
  const a = ip.trim().toLowerCase();
  return list.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean).some((e) => {
    if (e.endsWith("/64")) { const p = v6groups(e.slice(0, -3)), q = v6groups(a); return !!p && !!q && p.slice(0, 4).join(":") === q.slice(0, 4).join(":"); }
    return a === e;
  });
}

function v6groups(a) {
  if (!a.includes(":")) return null;
  const [head, tail] = a.split("::");
  const h = head ? head.split(":") : [], t = tail !== undefined && tail ? tail.split(":") : [];
  const g = tail === undefined ? h : [...h, ...Array(8 - h.length - t.length).fill("0"), ...t];
  if (g.length !== 8 || g.some((x) => !/^[0-9a-f]{1,4}$/.test(x))) return null;
  return g.map((x) => parseInt(x, 16).toString(16));
}

// A page address can carry something private: an invite or unsubscribe code, a record id, an email address.
// Any part that looks like one becomes ":id" here, so it never leaves the site. /invite/k3J9xQ2mP7vR4tYw8zL1 -> /invite/:id/
export function redactPath(path) {
  let p = String(path || "/");
  try { p = decodeURIComponent(p); } catch { /* keep as sent */ }
  return p.split("/").map((seg) => isIdLike(seg) ? ":id" : seg).join("/") || "/";
}

export function isIdLike(seg) {
  if (!seg) return false;
  const base = seg.replace(/\.[a-z0-9]{1,5}$/i, "");
  if (seg.includes("@")) return true;                                                     // an email address
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(base)) return true; // a uuid
  if (/^[0-9a-f]{12,}$/i.test(base) && /[0-9]/.test(base)) return true;                   // a hex id or hash
  if (/^\d{5,}$/.test(base)) return true;                                                 // a long number
  const slug = base.includes("-") && base.split("-").every((w) => w.length > 0 && w.length <= 12);             // words-and-dates-like-this
  if (base.length >= 16 && /[0-9]/.test(base) && /[a-z]/i.test(base) && !slug) return true;            // a random code
  return false;
}
