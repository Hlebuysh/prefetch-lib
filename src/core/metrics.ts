import type { Feedback, SpeculationAction } from '../types.ts';
import type { Round } from './feedback.ts';
import { logLoss } from '../ml/math.ts';

export const ENSEMBLE_ID = '@ensemble';

const ACTIONS: readonly SpeculationAction[] = ['preconnect', 'prefetch', 'prerender'];

/** Качество одной модели (суммы; средние получаются делением на `weight`). */
export interface ModelMetrics {
  /** Суммарный вес размеченных примеров. */
  weight: number;
  brierSum: number;
  logLossSum: number;
  /** В скольких просмотрах с переходом модель высказывалась перед исходом… */
  ranked: number;
  /** …и в скольких из них её лучший кандидат совпал с фактическим переходом. */
  top1: number;
}

/**
 * Аддитивные счётчики: снимки из разных вкладок и сессий складываются
 * покомпонентно (см. `mergeMetrics`), производные показатели считает `summarize`.
 */
export interface MetricsSnapshot {
  /** Завершённые просмотры страниц. */
  views: number;
  /** Просмотры, закончившиеся переходом по известному URL. */
  navigations: number;
  speculations: Record<SpeculationAction, number>;
  /** Спекуляции, совпавшие с фактическим переходом. */
  hits: Record<SpeculationAction, number>;
  /** Сумма опережений (мс от спекуляции до клика) по попаданиям. */
  leadMsSum: number;
  models: Record<string, ModelMetrics>;
}

export interface SpeculationRecord {
  action: SpeculationAction;
  ts: number;
  probability: number;
}

export function emptyMetrics(): MetricsSnapshot {
  return {
    views: 0,
    navigations: 0,
    speculations: { preconnect: 0, prefetch: 0, prerender: 0 },
    hits: { preconnect: 0, prefetch: 0, prerender: 0 },
    leadMsSum: 0,
    models: {},
  };
}

function emptyModel(): ModelMetrics {
  return { weight: 0, brierSum: 0, logLossSum: 0, ranked: 0, top1: 0 };
}

export function mergeMetrics(a: MetricsSnapshot, b: MetricsSnapshot): MetricsSnapshot {
  const out = emptyMetrics();
  out.views = a.views + b.views;
  out.navigations = a.navigations + b.navigations;
  out.leadMsSum = a.leadMsSum + b.leadMsSum;
  for (const action of ACTIONS) {
    out.speculations[action] = a.speculations[action] + b.speculations[action];
    out.hits[action] = a.hits[action] + b.hits[action];
  }
  for (const src of [a.models, b.models]) {
    for (const [id, m] of Object.entries(src)) {
      const t = (out.models[id] ??= emptyModel());
      t.weight += m.weight;
      t.brierSum += m.brierSum;
      t.logLossSum += m.logLossSum;
      t.ranked += m.ranked;
      t.top1 += m.top1;
    }
  }
  return out;
}

export interface MetricsSummary {
  views: number;
  navigations: number;
  /** Загрузочные спекуляции (prefetch + prerender). */
  speculations: number;
  hits: number;
  /** Точность: доля спекуляций, которые пригодились (hit ratio). */
  precision: number;
  /** Полнота: доля переходов, к которым страница была подготовлена заранее. */
  recall: number;
  /** Доля спекуляций, потраченных впустую (waste ratio). */
  wasteRatio: number;
  /** Среднее опережение клика, мс — верхняя оценка сэкономленного ожидания. */
  meanLeadMs: number;
  models: Record<string, { examples: number; brier: number; logLoss: number; top1Accuracy: number }>;
}

export function summarize(m: MetricsSnapshot): MetricsSummary {
  const speculations = m.speculations.prefetch + m.speculations.prerender;
  const hits = m.hits.prefetch + m.hits.prerender;
  const ratio = (a: number, b: number) => (b > 0 ? a / b : 0);
  const models: MetricsSummary['models'] = {};
  for (const [id, x] of Object.entries(m.models)) {
    models[id] = {
      examples: x.weight,
      brier: ratio(x.brierSum, x.weight),
      logLoss: ratio(x.logLossSum, x.weight),
      top1Accuracy: ratio(x.top1, x.ranked),
    };
  }
  return {
    views: m.views,
    navigations: m.navigations,
    speculations,
    hits,
    precision: ratio(hits, speculations),
    recall: ratio(hits, m.navigations),
    wasteRatio: speculations > 0 ? 1 - hits / speculations : 0,
    meanLeadMs: ratio(m.leadMsSum, hits + m.hits.preconnect),
    models,
  };
}

/** Накопитель метрик одного контекста исполнения. */
export class Metrics {
  private data = emptyMetrics();

  recordSpeculation(action: SpeculationAction): void {
    this.data.speculations[action] += 1;
  }

  /** Учесть завершённый просмотр: исход, журнал тактов и выполненные спекуляции. */
  recordView(feedback: Feedback, rounds: readonly Round[], ledger: ReadonlyMap<string, SpeculationRecord>): void {
    const { outcome } = feedback;
    this.data.views += 1;
    if (outcome.url !== null) {
      this.data.navigations += 1;
      const spec = ledger.get(outcome.url);
      if (spec) {
        this.data.hits[spec.action] += 1;
        this.data.leadMsSum += Math.max(0, outcome.ts - spec.ts);
      }
      this.recordRanking(rounds, outcome.url);
    }
    for (const [id, examples] of Object.entries(feedback.examples)) this.recordCalibration(id, examples);
    this.recordCalibration(ENSEMBLE_ID, feedback.combined);
  }

  private recordCalibration(id: string, examples: readonly { probability: number; label: 0 | 1; weight: number }[]): void {
    if (!examples.length) return;
    const m = (this.data.models[id] ??= emptyModel());
    for (const e of examples) {
      m.weight += e.weight;
      m.brierSum += e.weight * (e.probability - e.label) ** 2;
      m.logLossSum += e.weight * logLoss(e.probability, e.label);
    }
  }

  /** Top-1: совпал ли самый вероятный кандидат модели в последнем такте с переходом. */
  private recordRanking(rounds: readonly Round[], actual: string): void {
    const judged = new Set<string>();
    const judge = (id: string, items: readonly { url: string; probability: number }[]) => {
      if (judged.has(id) || !items.length) return;
      judged.add(id);
      const m = (this.data.models[id] ??= emptyModel());
      const best = items.reduce((a, b) => (b.probability > a.probability ? b : a));
      m.ranked += 1;
      if (best.url === actual) m.top1 += 1;
    };
    for (let i = rounds.length - 1; i >= 0; i--) {
      for (const [id, predictions] of rounds[i].perPredictor) judge(id, predictions);
      judge(ENSEMBLE_ID, rounds[i].scored);
    }
  }

  snapshot(): MetricsSnapshot {
    return mergeMetrics(this.data, emptyMetrics());
  }

  /** Вернуть накопленное и обнулить — для передачи приращений в другой контекст. */
  drain(): MetricsSnapshot {
    const out = this.data;
    this.data = emptyMetrics();
    return out;
  }
}
