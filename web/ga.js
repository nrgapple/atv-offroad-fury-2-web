// Google Analytics 4 loader (research/ANALYTICS.md). The Worker injects this
// module with data-ga-id only when GA_MEASUREMENT_ID is configured; it loads
// gtag.js under the same rules as the Cloudflare counters (no automated
// browsers, Do Not Track, Global Privacy Control, ?stats=off or local hosts).
import { analyticsAllowed, deviceContext, gaMeasurementId, gtag } from './analytics.js';

const id = gaMeasurementId();
if (id && analyticsAllowed()) {
  const { device, display } = deviceContext();
  gtag('js', new Date());
  gtag('set', 'user_properties', { device_kind: device, display_mode: display });
  gtag('config', id, { page_title: document.title });
  const script = document.createElement('script');
  script.async = true;
  script.src = `https://www.googletagmanager.com/gtag/js?id=${id}`;
  document.head.append(script);
  // Outbound links (GitHub, releases, Discord) and app installs.
  addEventListener('click', event => {
    const link = event.target instanceof Element ? event.target.closest('a[href]') : null;
    if (!link) return;
    const url = new URL(link.href, location.href);
    if (url.origin !== location.origin) gtag('event', 'click', { link_domain: url.hostname, link_url: url.origin + url.pathname, outbound: true });
    else if (/\.(zip|dmg|exe|apk|AppImage)$/.test(url.pathname)) gtag('event', 'file_download', { file_name: url.pathname.split('/').pop(), link_url: url.pathname });
  }, { capture: true });
  addEventListener('appinstalled', () => gtag('event', 'app_installed'));
}
