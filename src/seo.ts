import type { Env } from './types';
import { clerkDomain } from './auth';
import { SET_ERRORS } from './setRequests';

export const SITE_ORIGIN = 'https://yondetotte.oshi-katsu.com';

// Clerk's Frontend API host comes from the publishable key (custom domain in production,
// *.clerk.accounts.dev in development), so the policy names that exact host only.
// Clerk's documented CSP also needs img.clerk.com and Cloudflare Turnstile for bot protection.
export function contentSecurityPolicy(url: URL, env: Pick<Env, 'CLERK_PUBLISHABLE_KEY'>) {
  let clerk: string[] = [];
  if (env.CLERK_PUBLISHABLE_KEY) {
    try {
      clerk = ['https://' + clerkDomain(env.CLERK_PUBLISHABLE_KEY)];
    } catch {}
  }
  const turnstile = 'https://challenges.cloudflare.com';
  const socket = (url.protocol === 'https:' ? 'wss://' : 'ws://') + url.host;
  const directives: [string, ...string[]][] = [
    ['default-src', "'self'"],
    ['script-src', "'self'", ...clerk, ...(clerk.length ? [turnstile] : [])],
    ['style-src', "'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
    ['font-src', "'self'", 'https://fonts.gstatic.com'],
    ['img-src', "'self'", 'data:', 'blob:', ...(clerk.length ? ['https://img.clerk.com'] : [])],
    ['media-src', "'self'", 'data:', 'blob:'],
    // data:/blob: — app.js reads canvas data URLs and recordings with fetch() before uploading.
    ['connect-src', "'self'", 'data:', 'blob:', socket, ...clerk],
    ['worker-src', "'self'", 'blob:'],
    ['frame-src', ...(clerk.length ? [turnstile] : ["'none'"])],
    ['frame-ancestors', "'none'"],
    ['base-uri', "'self'"],
    ['object-src', "'none'"],
    ['form-action', "'self'"],
  ];
  return directives.map((d) => d.join(' ')).join('; ');
}

function setPageState(url: URL) {
  if (url.pathname !== '/set/' && url.pathname !== '/set/index.html') return null;
  if (url.searchParams.get('registered') === '1') return { registered: true as const };
  const code = url.searchParams.get('error');
  if (code && Object.hasOwn(SET_ERRORS, code)) return { code, error: SET_ERRORS[code] };
  return null;
}

export async function publicPage(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const setState = setPageState(url);
  const noindex = url.origin !== SITE_ORIGIN || url.searchParams.has('room') || !!setState;
  if (url.pathname === '/index.html') {
    const headers = new Headers({ Location: `${url.origin}/${url.search}` });
    if (noindex) headers.set('X-Robots-Tag', 'noindex, nofollow');
    return new Response(null, { status: 308, headers });
  }
  if (url.pathname === '/robots.txt' && url.origin !== SITE_ORIGIN) {
    return new Response(req.method === 'HEAD' ? null : 'User-agent: *\nDisallow: /\n', {
      headers: { 'Content-Type': 'text/plain; charset=utf-8', 'X-Robots-Tag': 'noindex, nofollow' },
    });
  }
  const asset = await env.ASSETS.fetch(req);
  const headers = new Headers(asset.headers);
  if (url.pathname === '/sitemap.xml')
    headers.set('Content-Type', 'application/xml; charset=utf-8');
  if (url.pathname === '/robots.txt') headers.set('Content-Type', 'text/plain; charset=utf-8');
  if (noindex) {
    headers.set('X-Robots-Tag', 'noindex, nofollow');
    headers.set('Cache-Control', 'no-store');
  }
  const html = !!headers.get('Content-Type')?.includes('text/html');
  const rewrite = noindex && req.method === 'GET' && asset.status === 200 && html;
  if (rewrite) {
    headers.delete('Content-Length');
    headers.delete('ETag');
  }
  headers.set('X-Content-Type-Options', 'nosniff');
  headers.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  headers.set(
    'Permissions-Policy',
    'camera=(), geolocation=(), payment=(), usb=(), microphone=(self)',
  );
  // HTML documents only: a worker script's own CSP would apply to it (WASM TTS in tests/wasm.mjs).
  if (html) headers.set('Content-Security-Policy', contentSecurityPolicy(url, env));
  let response = new Response(asset.body, {
    status: asset.status,
    statusText: asset.statusText,
    headers,
  });
  if (rewrite) {
    let rewriter = new HTMLRewriter().on('meta[name="robots"]', {
      element(element) {
        element.setAttribute('content', 'noindex, nofollow');
      },
    });
    // Result of the no-JavaScript form post (303 from /api/set-requests), rendered server-side.
    if (setState?.registered)
      rewriter = rewriter
        .on('#set-form', {
          element(e) {
            e.setAttribute('hidden', '');
          },
        })
        .on('#set-success', {
          element(e) {
            e.removeAttribute('hidden');
          },
        })
        .on('#set-ok', {
          element(e) {
            e.setInnerContent('登録しました。販売開始のお知らせをお送りします。');
          },
        });
    else if (setState?.error) {
      const message = setState.error;
      rewriter = rewriter.on('#set-error', {
        element(e) {
          e.setInnerContent(message);
        },
      });
      if (setState.code === 'email')
        rewriter = rewriter.on('#set-email', {
          element(e) {
            e.setAttribute('aria-invalid', 'true');
            e.setAttribute('aria-describedby', 'set-error');
          },
        });
    }
    response = rewriter.transform(response);
  }
  return response;
}
