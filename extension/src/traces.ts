// Хранилище записанных просмотров в фоновом воркере.
//
// Записи за несколько недель занимают десятки мегабайт, а воркер выгружается
// при простое и при каждом запуске восстанавливает состояние. Поэтому записи
// лежат порциями по CHUNK штук в отдельных ключах chrome.storage.local, а в
// памяти держатся только открытая (последняя) порция, ещё не сохранённые
// порции и оглавление. Сохранение перезаписывает лишь изменённые порции.

import type { RecordedView } from '../../src/index.ts';

/** Запись в хранилище: обезличенный просмотр, настройки и факты о загрузке следующей страницы. */
export interface StoredTrace extends RecordedView {
  config: { models: string[]; combiner: string; thrift: number; dryRun: boolean; mechanism: string; version?: string };
  /** Загрузка страницы, на которую перешли (если переход был в этой вкладке). */
  load?: { prefetched: boolean; prerendered: boolean; ttfbMs: number };
  /**
   * Уход со страницы, подтверждённый браузером: `t` — мс от конца просмотра, `transition` —
   * transitionType или `closed`. Нет поля — исход неизвестен (воркер не увидел события).
   */
  exit?: { t: number; url: string | null; transition: string; qualifiers: string[] };
  /** Страницы, открытые отсюда в других вкладках. */
  opened?: { t: number; url: string }[];
}

/** Подмножество chrome.storage.StorageArea, которое нужно хранилищу. */
export interface KeyValueArea {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
  remove(keys: string | string[]): Promise<void>;
}

interface Meta {
  /** Номера порций по порядку, от старых к новым. */
  chunks: number[];
  next: number;
  total: number;
}

export interface TraceRef {
  chunk: number;
  index: number;
}

export class TraceStore {
  static readonly CHUNK = 100;
  private readonly area: KeyValueArea;
  private readonly prefix: string;
  private readonly maxChunks: number;
  private meta: Meta = { chunks: [], next: 0, total: 0 };
  /** Номер открытой порции, в которую идут новые записи. */
  private openId: number | null = null;
  /** Порции в памяти: открытая и изменённые с последнего сохранения. */
  private readonly loaded = new Map<number, StoredTrace[]>();
  private readonly dirty = new Set<number>();
  private metaDirty = false;
  private patching: Promise<void> = Promise.resolve();

  constructor(area: KeyValueArea, options: { prefix?: string; maxChunks?: number } = {}) {
    this.area = area;
    this.prefix = options.prefix ?? 'webprefetch.traces';
    this.maxChunks = options.maxChunks ?? 300;
  }

  get size(): number {
    return this.meta.total;
  }

  private key(id: number | 'meta'): string {
    return `${this.prefix}.${id}`;
  }

  async load(): Promise<void> {
    const metaKey = this.key('meta');
    this.meta = ((await this.area.get(metaKey))[metaKey] as Meta | undefined) ?? { chunks: [], next: 0, total: 0 };
    this.loaded.clear();
    this.dirty.clear();
    this.metaDirty = false;
    this.openId = null;
    const last = this.meta.chunks[this.meta.chunks.length - 1];
    if (last === undefined) return;
    const items = ((await this.area.get(this.key(last)))[this.key(last)] as StoredTrace[] | undefined) ?? [];
    if (items.length < TraceStore.CHUNK) {
      this.openId = last;
      this.loaded.set(last, items);
    }
  }

  /** Добавить запись; возвращает ссылку на неё для последующего дополнения. */
  add(trace: StoredTrace): TraceRef {
    if (this.openId === null) {
      this.openId = this.meta.next++;
      this.loaded.set(this.openId, []);
      this.meta.chunks.push(this.openId);
    }
    const chunk = this.openId;
    const items = this.loaded.get(chunk)!;
    const index = items.push(trace) - 1;
    this.dirty.add(chunk);
    this.meta.total += 1;
    this.metaDirty = true;
    if (items.length >= TraceStore.CHUNK) this.openId = null; // остаётся в памяти до сохранения
    return { chunk, index };
  }

  /** Дополнить сохранённую запись (например, временем загрузки следующей страницы). */
  async patch(ref: TraceRef, patch: Partial<StoredTrace>): Promise<void> {
    const inMemory = this.loaded.get(ref.chunk);
    if (inMemory) {
      if (!inMemory[ref.index]) return;
      Object.assign(inMemory[ref.index], patch);
      this.dirty.add(ref.chunk);
      return;
    }
    // Порция читается и пишется целиком: одновременные дополнения затирали бы друг друга.
    const patched = this.patching.then(async () => {
      const key = this.key(ref.chunk);
      const items = (await this.area.get(key))[key] as StoredTrace[] | undefined;
      if (!items?.[ref.index]) return; // порция уже вытеснена
      Object.assign(items[ref.index], patch);
      await this.area.set({ [key]: items });
    });
    this.patching = patched.catch(() => {});
    await patched;
  }

  async save(): Promise<void> {
    const items: Record<string, unknown> = {};
    const evicted: string[] = [];
    while (this.meta.chunks.length > this.maxChunks) {
      const id = this.meta.chunks.shift()!;
      evicted.push(this.key(id));
      this.loaded.delete(id);
      this.dirty.delete(id);
      this.meta.total -= TraceStore.CHUNK;
      this.metaDirty = true;
    }
    for (const id of this.dirty) items[this.key(id)] = this.loaded.get(id);
    if (this.metaDirty) items[this.key('meta')] = this.meta;
    this.dirty.clear();
    this.metaDirty = false;
    for (const id of [...this.loaded.keys()]) if (id !== this.openId) this.loaded.delete(id);
    if (Object.keys(items).length) await this.area.set(items);
    if (evicted.length) await this.area.remove(evicted);
  }

  /** Все записи, от старых к новым. */
  async all(): Promise<StoredTrace[]> {
    await this.save();
    const keys = this.meta.chunks.map((id) => this.key(id));
    if (!keys.length) return [];
    const stored = await this.area.get(keys);
    return keys.flatMap((key) => (stored[key] as StoredTrace[] | undefined) ?? []);
  }

  async clear(): Promise<void> {
    const keys = [...this.meta.chunks.map((id) => this.key(id)), this.key('meta')];
    this.meta = { chunks: [], next: this.meta.next, total: 0 };
    this.openId = null;
    this.loaded.clear();
    this.dirty.clear();
    this.metaDirty = false;
    await this.area.remove(keys);
  }
}
