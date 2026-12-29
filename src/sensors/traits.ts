import type { LinkArea, LinkTraits } from '../types.ts';

/** Часть интерфейса `Element`, которой хватает признакам: их же считает разбор внешних датасетов без браузера. */
export interface TraitElement {
  readonly tagName: string;
  readonly textContent: string | null;
  readonly parentElement: TraitElement | null;
  readonly previousElementSibling: TraitElement | null;
  readonly nextElementSibling: TraitElement | null;
  getAttribute(name: string): string | null;
  getElementsByTagName(tag: string): { readonly length: number };
}

const AREAS: Record<string, LinkArea> = {
  nav: 'nav', navigation: 'nav', menu: 'nav', menubar: 'nav',
  header: 'header', banner: 'header',
  main: 'main',
  aside: 'aside', complementary: 'aside',
  footer: 'footer', contentinfo: 'footer',
};
const HEADINGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const IMAGES = ['img', 'picture', 'svg', 'video'];

/** Дальше этого числа место в списке не различается: иначе бесконечная лента меняла бы признаки всех ссылок. */
const MAX_SIBLINGS = 30;
const MAX_TEXT = 200;
/** На сколько уровней вверх искать повторяющийся блок: карточка редко глубже. */
const LIST_DEPTH = 6;
const MIN_LIST = 3;

const tagOf = (e: TraitElement): string => e.tagName.toLowerCase();

function countSiblings(e: TraitElement, direction: 'previousElementSibling' | 'nextElementSibling'): number {
  let n = 0;
  for (let s = e[direction]; s && n < MAX_SIBLINGS; s = s[direction]) if (s.tagName === e.tagName) n += 1;
  return n;
}

/** Место ссылки в структуре страницы. Текст не сохраняется, только его длина. */
export function linkTraits(link: TraitElement): LinkTraits {
  let area: LinkArea = 'none';
  /** Шапка и подвал внутри статьи относятся к ней, а не к странице. */
  let edge: LinkArea | undefined;
  let position = 0;
  let siblings = 1;
  let heading = headingInside(link);
  let paragraph = false;
  let table = false;
  let article = false;

  let depth = 0;
  for (let e: TraitElement | null = link; e; e = e.parentElement, depth++) {
    const tag = tagOf(e);
    if (siblings === 1 && depth <= LIST_DEPTH) {
      const before = countSiblings(e, 'previousElementSibling');
      const total = before + 1 + countSiblings(e, 'nextElementSibling');
      if (total >= MIN_LIST) [position, siblings] = [before, Math.min(total, MAX_SIBLINGS)];
    }
    if (HEADINGS.has(tag)) heading = true;
    else if (tag === 'p') paragraph = true;
    else if (tag === 'td' || tag === 'th') table = true;
    if (area !== 'none') continue;
    const found = AREAS[e.getAttribute('role') ?? ''] ?? AREAS[tag];
    if (tag === 'article' || tag === 'section' || found === 'main') edge = undefined;
    if (tag === 'article') article = true;
    if (found === 'header' || found === 'footer') edge ??= found;
    else if (found) area = found;
  }
  if (area === 'none' && edge) area = edge;

  return {
    area,
    position,
    siblings,
    textLength: Math.min(MAX_TEXT, (link.textContent ?? '').replace(/\s+/g, ' ').trim().length),
    image: IMAGES.some((tag) => link.getElementsByTagName(tag).length > 0),
    heading,
    paragraph,
    table,
    article,
  };
}

function headingInside(link: TraitElement): boolean {
  for (const tag of HEADINGS) if (link.getElementsByTagName(tag).length > 0) return true;
  return false;
}
