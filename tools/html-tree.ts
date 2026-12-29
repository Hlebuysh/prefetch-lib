// Дерево HTML без браузера: ровно то, что нужно `linkTraits` для разбора сохранённых страниц.

import type { TraitElement } from '../src/sensors/traits.ts';

const VOID = new Set(['area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr']);
const TOKEN = /<!--[\s\S]*?-->|<![^>]*>|<(\/?)([a-zA-Z][\w:-]*)((?:"[^"]*"|'[^']*'|[^'">])*)>|([^<]+|<)/g;
const ATTRIBUTE = /([^\s=/"'>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

export class TreeElement implements TraitElement {
  readonly tagName: string;
  readonly parentElement: TreeElement | null;
  previousElementSibling: TreeElement | null = null;
  nextElementSibling: TreeElement | null = null;
  readonly children: TreeElement[] = [];
  readonly nodes: (TreeElement | string)[] = [];
  private readonly source: string;
  private parsed?: Map<string, string>;

  constructor(tagName: string, source: string, parentElement: TreeElement | null) {
    this.tagName = tagName;
    this.source = source;
    this.parentElement = parentElement;
  }

  get attributes(): Map<string, string> {
    return (this.parsed ??= new Map([...this.source.matchAll(ATTRIBUTE)].map((m) => [m[1].toLowerCase(), m[2] ?? m[3] ?? m[4] ?? ''])));
  }

  get textContent(): string {
    return this.nodes.map((n) => (typeof n === 'string' ? n : n.textContent)).join('');
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  getElementsByTagName(tag: string): TreeElement[] {
    return this.children.flatMap((c) => [...(c.tagName === tag ? [c] : []), ...c.getElementsByTagName(tag)]);
  }
}

export function parseHtml(html: string): { root: TreeElement; elements: TreeElement[] } {
  const root = new TreeElement('#root', '', null);
  const elements: TreeElement[] = [];
  let current = root;
  for (const [, closing, name, attributes, text] of html.matchAll(TOKEN)) {
    if (text !== undefined) {
      current.nodes.push(text);
    } else if (name && closing) {
      let open: TreeElement | null = current;
      while (open && open.tagName !== name.toLowerCase()) open = open.parentElement;
      if (open) current = open.parentElement ?? root;
    } else if (name) {
      const element = new TreeElement(name.toLowerCase(), attributes, current === root ? null : current);
      const siblings = current.children;
      const last = siblings.at(-1);
      if (last) [last.nextElementSibling, element.previousElementSibling] = [element, last];
      siblings.push(element);
      current.nodes.push(element);
      elements.push(element);
      if (!VOID.has(element.tagName) && !attributes.endsWith('/')) current = element;
    }
  }
  return { root, elements };
}
