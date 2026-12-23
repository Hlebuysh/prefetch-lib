// Подтверждение исхода просмотра: страница при выгрузке не знает, куда ушёл
// пользователь, а воркер видит переход (webNavigation) и закрытие вкладки.
// Порядок «запись просмотра» и «событие браузера» не гарантирован, поэтому
// соединение работает в обе стороны.

import type { RecordedView } from '../../src/index.ts';
import type { StoredTrace, TraceRef } from './traces.ts';

export interface ExitEvent {
  ts: number;
  /** Обезличенный адрес; `null` — закрытие вкладки или служебная страница браузера. */
  url: string | null;
  /** `transitionType` браузера либо `closed`. */
  transition: string;
  qualifiers: string[];
}

interface LastTrace {
  view: Pick<RecordedView, 'doc' | 'seq' | 'start'>;
  end: number;
  ref: Promise<TraceRef>;
  awaiting: boolean;
  opened: NonNullable<StoredTrace['opened']>;
}

const MATCH_MS = 2000;
const CLOSED_TAB_MS = 5000;

export class ExitTracker {
  private readonly last = new Map<number, LastTrace>();
  private readonly early = new Map<number, ExitEvent>();
  private readonly openings = new Map<number, { ts: number; url: string }[]>();
  private readonly patch: (ref: TraceRef, patch: Partial<StoredTrace>) => Promise<void>;

  constructor(patch: (ref: TraceRef, patch: Partial<StoredTrace>) => Promise<void>) {
    this.patch = patch;
  }

  async onTrace(tab: number, view: RecordedView, ref: Promise<TraceRef>): Promise<void> {
    const end = view.start + view.outcome.t;
    const opened = (this.openings.get(tab) ?? []).filter((o) => o.ts >= view.start).map((o) => ({ t: o.ts - view.start, url: o.url }));
    this.openings.delete(tab);
    const last: LastTrace = { view, end, ref, awaiting: view.outcome.kind !== 'navigation', opened };
    this.last.set(tab, last);
    if (opened.length) await this.patch(await ref, { opened: [...opened] });

    const exit = this.early.get(tab);
    // Переход, которым открыли саму эту страницу, произошёл до начала просмотра.
    if (!exit || !last.awaiting || exit.ts < view.start || Math.abs(exit.ts - end) > MATCH_MS) return;
    this.early.delete(tab);
    await this.attach(last, exit);
  }

  async onResult(tab: number, doc: string, seq: number, result: StoredTrace['result']): Promise<void> {
    const last = this.last.get(tab);
    if (!last || last.view.doc !== doc || last.view.seq !== seq) return;
    last.awaiting = false;
    await this.patch(await last.ref, { result });
  }

  async onExit(tab: number, exit: ExitEvent): Promise<void> {
    if (exit.transition === 'closed') setTimeout(() => this.forget(tab), CLOSED_TAB_MS);
    const last = this.last.get(tab);
    if (last?.awaiting && exit.ts >= last.end - MATCH_MS) await this.attach(last, exit);
    else this.early.set(tab, exit);
  }

  async onOpened(tab: number, opening: { ts: number; url: string }): Promise<void> {
    const last = this.last.get(tab);
    if (last?.awaiting) {
      last.opened.push({ t: opening.ts - last.view.start, url: opening.url });
      await this.patch(await last.ref, { opened: [...last.opened] });
      return;
    }
    const list = this.openings.get(tab) ?? [];
    list.push(opening);
    this.openings.set(tab, list.slice(-50));
  }

  clear(): void {
    this.last.clear();
    this.early.clear();
    this.openings.clear();
  }

  private async attach(last: LastTrace, { ts, url, transition, qualifiers }: ExitEvent): Promise<void> {
    last.awaiting = false;
    await this.patch(await last.ref, { exit: { t: ts - last.end, url, transition, qualifiers } });
  }

  private forget(tab: number): void {
    this.last.delete(tab);
    this.early.delete(tab);
    this.openings.delete(tab);
  }
}
