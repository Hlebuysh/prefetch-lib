import type { StateStore } from '../types.ts';

/** Хранилище в памяти: тесты, симуляция, контексты без постоянной памяти. */
export class MemoryStore implements StateStore {
  private readonly data = new Map<string, string>();

  load(key: string): unknown {
    const raw = this.data.get(key);
    return raw === undefined ? undefined : JSON.parse(raw);
  }

  save(key: string, value: unknown): void {
    this.data.set(key, JSON.stringify(value));
  }
}

/**
 * Хранилище поверх Web Storage (по умолчанию localStorage).
 * Запись синхронная, поэтому состояние успевает сохраниться в обработчике
 * `pagehide`, когда асинхронные операции уже не гарантированы.
 */
export class WebStorageStore implements StateStore {
  private readonly storage: Pick<Storage, 'getItem' | 'setItem'>;

  constructor(storage: Pick<Storage, 'getItem' | 'setItem'> = localStorage) {
    this.storage = storage;
  }

  load(key: string): unknown {
    try {
      const raw = this.storage.getItem(key);
      return raw ? JSON.parse(raw) : undefined;
    } catch {
      return undefined;
    }
  }

  save(key: string, value: unknown): void {
    try {
      this.storage.setItem(key, JSON.stringify(value));
    } catch (error) {
      console.warn('[webprefetch] не удалось сохранить состояние моделей', error);
    }
  }
}
