// Всплывающее окно: настройки модулей и показатели качества.

import { ENSEMBLE_ID } from '../../src/index.ts';
import {
  COMBINERS,
  MODEL_CATALOG,
  MODEL_KEYS,
  loadSettings,
  saveSettings,
  type CombinerKey,
  type ExportResponse,
  type Message,
  type Settings,
  type StatsResponse,
} from './shared.ts';

const $ = <T extends HTMLElement = HTMLElement>(id: string): T => document.getElementById(id) as T;
const ask = <T>(message: Message): Promise<T> => chrome.runtime.sendMessage(message) as Promise<T>;
const percent = (x: number): string => `${(x * 100).toFixed(0)} %`;

let settings: Settings;

async function update(patch: Partial<Settings>): Promise<void> {
  settings = { ...settings, ...patch };
  await saveSettings(settings);
}

function renderSettings(): void {
  for (const id of ['enabled', 'dryRun', 'allowPrerender', 'collectDataset', 'collectTraces'] as const) {
    const box = $<HTMLInputElement>(id);
    box.checked = settings[id];
    box.onchange = () => void update({ [id]: box.checked });
  }

  const models = $('models');
  models.replaceChildren();
  for (const key of MODEL_KEYS) {
    const row = document.createElement('label');
    row.className = 'row';
    const text = document.createElement('span');
    text.textContent = MODEL_CATALOG[key].title;
    const hint = document.createElement('small');
    hint.textContent = MODEL_CATALOG[key].hint;
    text.append(hint);
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = settings.models[key];
    box.onchange = () => void update({ models: { ...settings.models, [key]: box.checked } });
    row.append(text, box);
    models.append(row);
  }

  const combiner = $<HTMLSelectElement>('combiner');
  combiner.replaceChildren(
    ...Object.entries(COMBINERS).map(([key, { title }]) => new Option(title, key, false, key === settings.combiner)),
  );
  combiner.onchange = () => void update({ combiner: combiner.value as CombinerKey });

  const mechanism = $<HTMLSelectElement>('mechanism');
  mechanism.value = settings.mechanism;
  mechanism.onchange = () => void update({ mechanism: mechanism.value as Settings['mechanism'] });

  const thrift = $<HTMLInputElement>('thrift');
  thrift.value = String(settings.thrift);
  $('thriftValue').textContent = String(settings.thrift);
  thrift.oninput = () => ($('thriftValue').textContent = thrift.value);
  thrift.onchange = () => void update({ thrift: Number(thrift.value) });
}

async function renderStats(): Promise<void> {
  const stats = await ask<StatsResponse | undefined>({ type: 'stats' });
  if (!stats) return;
  const { summary, loads } = stats;
  const has = summary.speculations > 0;
  $('precision').textContent = has ? percent(summary.precision) : '—';
  $('recall').textContent = summary.navigations ? percent(summary.recall) : '—';
  $('lead').textContent = summary.hits ? `${Math.round(summary.meanLeadMs)} мс` : '—';
  $('counts').textContent = `${summary.speculations} / ${summary.hits}`;
  const mean = (sum: number, n: number): string => (n > 0 ? `${Math.round(sum / n)}` : '—');
  const warm = loads.prefetched + loads.prerendered;
  $('ttfb').textContent = `${mean(loads.ttfbSumPrefetched, warm)} / ${mean(loads.ttfbSumOther, loads.total - warm)} мс`;
  $('datasetSize').textContent = `записей: ${stats.datasetSize}`;
  $('tracesSize').textContent = `просмотров: ${stats.tracesSize}`;

  const titles: Record<string, string> = { [ENSEMBLE_ID]: 'Ансамбль' };
  for (const key of MODEL_KEYS) titles[key] = MODEL_CATALOG[key].title;
  const rows = Object.entries(summary.models).map(([id, m]) => {
    const tr = document.createElement('tr');
    const cells = [
      titles[id] ?? id,
      percent(m.top1Accuracy),
      m.brier.toFixed(3),
      stats.shares?.[id] !== undefined ? percent(stats.shares[id]) : '—',
    ];
    tr.append(...cells.map((text) => Object.assign(document.createElement('td'), { textContent: text })));
    return tr;
  });
  if (rows.length) $('quality').replaceChildren(...rows);
}

$('export').onclick = async () => {
  const data = await ask<ExportResponse>({ type: 'export' });
  // Без отступов: записи траекторий занимают десятки мегабайт.
  const blob = new Blob([JSON.stringify(data)], { type: 'application/json' });
  const a = Object.assign(document.createElement('a'), {
    href: URL.createObjectURL(blob),
    download: `webprefetch-${data.exportedAt.slice(0, 10)}.json`,
  });
  a.click();
  URL.revokeObjectURL(a.href);
};

$('reset').onclick = async () => {
  if (!confirm('Удалить выученные модели, статистику, датасет и записи просмотров?')) return;
  await ask({ type: 'reset' });
  location.reload();
};

settings = await loadSettings();
renderSettings();
await renderStats();
