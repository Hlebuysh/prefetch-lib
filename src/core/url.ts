/** Нормализация URL и фильтр безопасных для предзагрузки адресов. */

/** Параметры, не влияющие на содержимое страницы (метки рекламных кампаний). */
const TRACKING_PARAMS = /^(utm_\w+|gclid|fbclid|yclid|ysclid|msclkid|_openstat|mc_[ce]id)$/i;

/**
 * Адреса, запрос которых может иметь побочный эффект. GET обязан быть
 * безопасным (RFC 9110, §9.2.1), но на практике «выход» и «удалить»
 * нередко реализованы ссылками, поэтому такие URL не предзагружаются.
 */
const UNSAFE_PATH = /(log|sign)[-_]?out|logoff|delete|remove|destroy|unsubscribe|add[-_]?to[-_]?cart|\/cart\/add|checkout|\/pay(ment)?\b/i;

const NON_DOCUMENT_EXT = /\.(zip|rar|7z|gz|exe|msi|dmg|apk|pdf|docx?|xlsx?|pptx?|mp[34]|avi|mov|mkv|iso)$/i;

/**
 * Приводит URL к каноническому виду: абсолютный адрес без фрагмента и
 * рекламных меток, с отсортированными параметрами. Одинаковые страницы
 * получают одинаковый ключ — это уменьшает разреженность статистики.
 */
export function normalizeUrl(url: string, base?: string): string {
  let u: URL;
  try {
    u = new URL(url, base);
  } catch {
    return url;
  }
  u.hash = '';
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k));
  params.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  u.search = new URLSearchParams(params).toString();
  return u.toString();
}

export function sameOrigin(a: string, b: string): boolean {
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** Можно ли спекулятивно запрашивать `url`, находясь на странице `pageUrl`. */
export function isPrefetchable(url: string, pageUrl: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (url === pageUrl) return false;
  if (NON_DOCUMENT_EXT.test(u.pathname)) return false;
  return !UNSAFE_PATH.test(u.pathname + u.search);
}
