// Прогон модели по логу навигации.
//
// Основной режим — prequential (test-then-train): на каждом шаге модель
// сначала выдаёт прогноз, и только затем узнаёт фактический переход. Так
// оценивается именно то, как модель работает в проде, где она дообучается
// на ходу и постоянно сталкивается с «холодными» состояниями. Режим holdout
// (обучение на первой доле сессий, замер на остальных) оставлен для
// сопоставимости с работами, где оценка ведётся на отложенной выборке.

import { MetricsAccumulator } from './metrics.js';
import { UtilitySelector, ResourceSizeModel } from '../src/utility.js';
import { DEFAULT_CONFIG } from '../src/config.js';

export const DEFAULT_NET = { effectiveType: '4g', saveData: false, rttMs: 100, downlinkMbps: 10 };

/**
 * @param {string[][]} sessions
 * @param {object} model  модель из eval/models.js
 * @param {object} options  { sizes, net, mode: 'prequential'|'holdout', trainRatio, warmupRatio }
 */
export function replay(sessions, model, options = {}) {
  const {
    sizes = new Map(),
    net = DEFAULT_NET,
    mode = 'prequential',
    trainRatio = 0.7,
    warmupRatio = 0.1,
  } = options;

  const sizeOf = (url) => sizes.get(url) ?? DEFAULT_CONFIG.defaultResourceBytes;
  const costModel = new UtilitySelector(DEFAULT_CONFIG, new ResourceSizeModel(0));
  const acc = new MetricsAccumulator(sizeOf, costModel, net);

  const trainUntil = mode === 'holdout' ? Math.floor(sessions.length * trainRatio) : 0;
  const measureFrom =
    mode === 'holdout' ? trainUntil : Math.floor(sessions.length * warmupRatio);

  let predictTimeMs = 0;

  for (let s = 0; s < sessions.length; s++) {
    const session = sessions[s];
    const training = mode === 'holdout' && s < trainUntil;
    const measuring = s >= measureFrom;
    const history = [];

    for (const actual of session) {
      if (history.length && !training) {
        if (model.setActual) model.setActual(actual);
        const t0 = performance.now();
        const ranked = model.rank(history);
        const issued = model.select(history, net);
        predictTimeMs += performance.now() - t0;
        if (measuring) acc.observe(issued, ranked, actual);
      }
      if (history.length && (training || mode === 'prequential')) {
        model.learn(history, actual);
      }
      model.observeSize(actual, sizeOf(actual));
      history.push(actual);
    }
  }

  acc.predictTimeMs = predictTimeMs;
  return { name: model.name, states: model.size(), ...acc.summary() };
}
