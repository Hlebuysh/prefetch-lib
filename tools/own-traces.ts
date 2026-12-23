// Преобразование записей расширения (экспорт JSON, поле `traces`) в трассы
// воспроизведения — тот же формат, что строится из The Attentive Cursor Dataset.
// Так собственные данные этапа 3 прогоняются теми же экспериментами.

import type { LinkCandidate, RecordedView } from '../src/index.ts';
import type { ReplayStep, Trace } from './cursor-replay.ts';

/**
 * Синтетический адрес для обезличенной записи. Политика и метрики сравнивают
 * адреса и их источники, поэтому хеш источника становится именем хоста (в hex:
 * имена хостов нечувствительны к регистру), а хеш адреса — путём.
 */
export function syntheticUrl(urlHash: string, originHash: string): string {
  return `https://o${toHex(originHash)}.test/${urlHash}`;
}

function toHex(base64url: string): string {
  const binary = atob(base64url.replaceAll('-', '+').replaceAll('_', '/'));
  let hex = '';
  for (let i = 0; i < binary.length; i++) hex += binary.charCodeAt(i).toString(16).padStart(2, '0');
  return hex;
}

/** Адреса записи: синтетические для обезличенной, исходные — для записи с открытыми адресами. */
function addresses(view: RecordedView): { page: string; links: string[] } {
  if (view.origin === undefined) return { page: view.url, links: view.links.map((l) => l.url) };
  return {
    page: syntheticUrl(view.url, view.origin),
    links: view.links.map((l) => syntheticUrl(l.url, l.origin ?? view.origin!)),
  };
}

type ConfirmedView = RecordedView & { exit?: { url: string | null; qualifiers: string[] } };

/**
 * Просмотры, которые нельзя считать отказом от ссылок: страница закрылась, а браузер
 * не подтвердил, куда ушли, либо человек лишь ждал медленной загрузки уже нажатой ссылки.
 */
export function withoutVerdict<T extends ConfirmedView>(views: readonly T[]): Set<T> {
  const byId = new Map(views.map((v) => [`${v.doc}:${v.seq}`, v]));
  return new Set(
    views.filter((v) => {
      if (v.outcome.kind !== 'unknown') return false;
      if (!v.exit) return true;
      const before = v.cause === 'reopen' ? byId.get(`${v.doc}:${v.seq! - 1}`) : undefined;
      return !!before && (v.exit.url === before.outcome.url || v.exit.qualifiers.includes('server_redirect'));
    }),
  );
}

/**
 * Трасса воспроизведения из записи просмотра. Кликом считается только клик
 * по ссылке, после которого состоялся переход по ней; переход иначе (SPA,
 * адресная строка) и закрытие страницы дают просмотр без клика.
 */
export function traceFromRecord(view: RecordedView, id: string): Trace {
  const { page, links } = addresses(view);
  const candidates: LinkCandidate[] = [];
  view.links.forEach((link, i) => {
    if (!link.rect || links[i] === page) return;
    const [x, y, width, height] = link.rect;
    candidates.push({ url: links[i], rect: { x, y, width, height }, inViewport: true, sameOrigin: link.sameOrigin });
  });

  const target = view.outcome.link;
  const steps: ReplayStep[] = [];
  let clicked: string | null = null;
  let hovered: string | null = null;
  for (const step of view.steps) {
    // Событие между прошлым кликом и открытием просмотра: важно лишь, что курсор уже на ссылке.
    if (step[1] < 0 && step[0] !== 'h') continue;
    switch (step[0]) {
      case 'p':
        steps.push({ ts: step[1], kind: 'pointer', x: step[2], y: step[3] });
        break;
      case 'h': {
        const url = links[step[2]];
        steps.push({ ts: Math.max(0, step[1]), kind: 'link-hover', url, phase: step[3] ? 'enter' : 'leave' });
        hovered = step[3] ? url : null;
        break;
      }
      case 'd':
        steps.push({ ts: step[1], kind: 'link-press', url: links[step[2]] });
        break;
      case 'c':
        if (step[2] === target) {
          steps.push({ ts: step[1], kind: 'link-click', url: links[step[2]] });
          clicked = links[step[2]];
        }
        break;
    }
    if (clicked) break;
  }
  const end = Math.max(view.outcome.t, steps.length ? steps[steps.length - 1].ts : 0);
  if (hovered) steps.push({ ts: end, kind: 'link-hover', url: hovered, phase: 'leave' });
  return { id, pageUrl: page, start: 0, end, steps, candidates, clicked };
}
