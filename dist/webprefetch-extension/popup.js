// src/ml/math.ts
var EPS = 1e-6;
function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}
function sigmoid(z) {
  return 1 / (1 + Math.exp(-clamp(z, -30, 30)));
}
function logit(p) {
  const q = clamp(p, EPS, 1 - EPS);
  return Math.log(q / (1 - q));
}

// src/core/metrics.ts
var ENSEMBLE_ID = "@ensemble";

// src/combiners/static.ts
function gather(perPredictor) {
  const table = /* @__PURE__ */ new Map();
  for (const [id, predictions] of perPredictor) {
    for (const p of predictions) {
      let row = table.get(p.url);
      if (!row) table.set(p.url, row = {});
      row[id] = Math.max(row[id] ?? 0, clamp(p.probability, 0, 1));
    }
  }
  return table;
}
function score(table, fuse) {
  const out = [];
  for (const [url, contributions] of table) {
    out.push({ url, probability: clamp(fuse(contributions), 0, 1), contributions });
  }
  return out.sort((a, b) => b.probability - a.probability);
}
var MaxCombiner = class {
  id = "max";
  combine(perPredictor) {
    return score(gather(perPredictor), (c) => Math.max(...Object.values(c)));
  }
};
var NoisyOrCombiner = class {
  id = "noisy-or";
  combine(perPredictor) {
    return score(gather(perPredictor), (c) => 1 - Object.values(c).reduce((acc, p) => acc * (1 - p), 1));
  }
};

// src/predictors/markov.ts
var SEP = "\n";
var MarkovPredictor = class {
  id;
  consumes = ["navigation"];
  counts = {};
  order;
  minSupport;
  prior;
  decay;
  maxContexts;
  topK;
  constructor(options = {}) {
    this.id = options.id ?? "markov";
    this.order = Math.max(1, options.order ?? 2);
    this.minSupport = options.minSupport ?? 2;
    this.prior = options.prior ?? 1;
    this.decay = options.decay ?? 1;
    this.maxContexts = options.maxContexts ?? 4e3;
    this.topK = options.topK ?? 5;
  }
  /** Число контекстов в модели (для диагностики). */
  get size() {
    return Object.keys(this.counts).length;
  }
  observe(event) {
    if (event.kind !== "navigation") return;
    const { url, trail, type } = event.data;
    if (type === "replace" || type === "traverse" || !trail.length || trail[trail.length - 1] === url) return;
    this.learnTransition(trail, url);
  }
  /** Учесть переход `history → next` для всех порядков от 1 до k. */
  learnTransition(history, next) {
    for (let o = 1; o <= Math.min(this.order, history.length); o++) {
      const key = history.slice(-o).join(SEP);
      const row = this.counts[key] ??= {};
      if (this.decay < 1) for (const u of Object.keys(row)) row[u] *= this.decay;
      row[next] = (row[next] ?? 0) + 1;
    }
    if (this.size > this.maxContexts) this.prune();
  }
  predict(ctx) {
    const history = ctx.history;
    for (let o = Math.min(this.order, history.length); o >= 1; o--) {
      const row = this.counts[history.slice(-o).join(SEP)];
      if (!row) continue;
      const total = Object.values(row).reduce((a, b) => a + b, 0);
      if (total < this.minSupport && o > 1) continue;
      const current = history[history.length - 1];
      return Object.entries(row).filter(([url]) => url !== current).map(([url, c]) => ({ url, probability: c / (total + this.prior) })).sort((a, b) => b.probability - a.probability).slice(0, this.topK);
    }
    return [];
  }
  /** Удалить 10 % контекстов с наименьшим числом наблюдений. */
  prune() {
    const totals = Object.entries(this.counts).map(
      ([key, row]) => [key, Object.values(row).reduce((a, b) => a + b, 0)]
    );
    totals.sort((a, b) => a[1] - b[1]);
    for (const [key] of totals.slice(0, Math.ceil(totals.length * 0.1))) delete this.counts[key];
  }
  exportState() {
    return { order: this.order, counts: this.counts };
  }
  importState(state) {
    const s = state;
    if (s?.counts && typeof s.counts === "object") this.counts = s.counts;
  }
  reset() {
    this.counts = {};
  }
};

// src/ml/logistic.ts
var OnlineLogisticRegression = class {
  w;
  b;
  w0;
  b0;
  /** Накопленные квадраты градиентов (AdaGrad). */
  g;
  gb;
  n = 0;
  lr;
  l2;
  g0;
  constructor(dim, options = {}) {
    this.w0 = options.weights ? options.weights.slice(0, dim) : new Array(dim).fill(0);
    if (this.w0.length !== dim) throw new Error(`\u043E\u0436\u0438\u0434\u0430\u043B\u043E\u0441\u044C ${dim} \u0432\u0435\u0441\u043E\u0432, \u043F\u043E\u043B\u0443\u0447\u0435\u043D\u043E ${this.w0.length}`);
    this.b0 = options.bias ?? 0;
    this.w = this.w0.slice();
    this.b = this.b0;
    this.g0 = Math.max(1e-8, options.initialAccumulator ?? 1);
    this.g = new Array(dim).fill(this.g0);
    this.gb = this.g0;
    this.lr = options.learningRate ?? 0.1;
    this.l2 = options.l2 ?? 1e-3;
  }
  /** Число обработанных примеров. */
  get updates() {
    return this.n;
  }
  get weights() {
    return this.w;
  }
  get bias() {
    return this.b;
  }
  predict(x) {
    let z = this.b;
    for (let i = 0; i < this.w.length; i++) z += this.w[i] * (x[i] ?? 0);
    return sigmoid(z);
  }
  update(x, label, weight = 1) {
    const err = (this.predict(x) - label) * weight;
    for (let i = 0; i < this.w.length; i++) {
      const grad = err * (x[i] ?? 0) + this.l2 * (this.w[i] - this.w0[i]);
      this.g[i] += grad * grad;
      this.w[i] -= this.lr / Math.sqrt(this.g[i]) * grad;
    }
    this.gb += err * err;
    this.b -= this.lr / Math.sqrt(this.gb) * err;
    this.n += 1;
  }
  reset() {
    this.w = this.w0.slice();
    this.b = this.b0;
    this.g.fill(this.g0);
    this.gb = this.g0;
    this.n = 0;
  }
  exportState() {
    return { w: this.w.slice(), b: this.b, g: this.g.slice(), gb: this.gb, n: this.n };
  }
  importState(state) {
    const s = state;
    if (!s || !Array.isArray(s.w) || s.w.length !== this.w.length) return;
    this.w = s.w.slice();
    this.b = typeof s.b === "number" ? s.b : this.b0;
    this.g = Array.isArray(s.g) && s.g.length === this.w.length ? s.g.slice() : this.g;
    this.gb = typeof s.gb === "number" ? s.gb : this.g0;
    this.n = typeof s.n === "number" ? s.n : 0;
  }
};

// src/predictors/feature.ts
var FeaturePredictor = class {
  id;
  consumes;
  horizonMs;
  extractor;
  model;
  maxCandidates;
  constructor(options) {
    this.id = options.id;
    this.extractor = options.extractor;
    this.consumes = options.extractor.consumes;
    this.horizonMs = options.horizonMs;
    this.maxCandidates = options.maxCandidates ?? 64;
    this.model = options.model ?? new OnlineLogisticRegression(options.extractor.names.length, options.logistic);
  }
  predict(ctx) {
    const shared = this.extractor.prepare(ctx);
    if (shared === null) return [];
    const out = [];
    for (const candidate of ctx.candidates) {
      const features = this.extractor.extract(candidate, ctx, shared);
      if (!features) continue;
      out.push({ url: candidate.url, probability: this.model.predict(features), features });
    }
    if (out.length <= this.maxCandidates) return out;
    return out.sort((a, b) => b.probability - a.probability).slice(0, this.maxCandidates);
  }
  learn(examples) {
    for (const e of examples) {
      if (e.features) this.model.update(e.features, e.label, e.weight);
    }
  }
  exportState() {
    return { features: this.extractor.names, model: this.model.exportState() };
  }
  importState(state) {
    const s = state;
    if (!s || !Array.isArray(s.features) || s.features.join("|") !== this.extractor.names.join("|")) return;
    this.model.importState(s.model);
  }
  reset() {
    this.model.reset();
  }
};

// src/predictors/link-geometry.ts
var linkGeometryExtractor = {
  names: ["area", "relativeArea", "centrality", "topness", "inViewport", "sameOrigin", "dwell"],
  prepare(ctx) {
    const { width, height } = ctx.viewport;
    if (width <= 0 || height <= 0) return null;
    let maxArea = 0;
    for (const c of ctx.candidates) if (c.rect) maxArea = Math.max(maxArea, c.rect.width * c.rect.height);
    if (maxArea <= 0) return null;
    return { viewArea: width * height, maxArea, halfDiagonal: Math.hypot(width, height) / 2 };
  },
  extract(c, ctx, s) {
    if (!c.rect) return null;
    const { width, height } = ctx.viewport;
    const area = c.rect.width * c.rect.height;
    const cx = c.rect.x + c.rect.width / 2;
    const cy = c.rect.y + c.rect.height / 2;
    return [
      // Корень сглаживает разброс: ссылка в 11 % экрана уже даёт 1.
      clamp(Math.sqrt(area / s.viewArea) * 3, 0, 1),
      area / s.maxArea,
      1 - clamp(Math.hypot(cx - width / 2, cy - height / 2) / s.halfDiagonal, 0, 1),
      1 - clamp(cy / height, 0, 1),
      c.inViewport ? 1 : 0,
      c.sameOrigin ? 1 : 0,
      // Логарифм времени на странице, насыщается на одной минуте.
      clamp(Math.log1p(ctx.dwellMs / 1e3) / Math.log1p(60), 0, 1)
    ];
  }
};
var GEOMETRY_PRIOR = {
  weights: [1, 1, 0.8, 0.3, 1, 0.4, 0],
  bias: -6,
  learningRate: 0.05
};
function createLinkGeometryPredictor(options = {}) {
  return new FeaturePredictor({
    id: options.id ?? "geometry",
    extractor: linkGeometryExtractor,
    logistic: { ...GEOMETRY_PRIOR, ...options.logistic }
  });
}

// src/predictors/pointer.ts
var VELOCITY_WINDOW_MS = 250;
var STALE_MS = 3e3;
var LOOKAHEAD_MS = 400;
var SCOPE_PX = 500;
var pointerKinematicsExtractor = {
  names: ["proximity", "heading", "approach", "onPath", "inside", "hoverDwell", "slowing"],
  consumes: ["pointer", "link-hover"],
  prepare(ctx) {
    const last = ctx.telemetry.last("pointer");
    if (!last || ctx.now - last.ts > STALE_MS) return null;
    const samples = ctx.telemetry.since("pointer", ctx.now - VELOCITY_WINDOW_MS);
    let vx = 0;
    let vy = 0;
    let slowing = 0;
    if (samples.length >= 2) {
      const first = samples[0];
      const dt = Math.max(1, last.ts - first.ts);
      vx = (last.data.x - first.data.x) / dt;
      vy = (last.data.y - first.data.y) / dt;
      if (samples.length >= 4) {
        const mid = samples.length >> 1;
        const early = segmentSpeed(samples[0], samples[mid]);
        const late = segmentSpeed(samples[mid], last);
        if (early > 0.1) slowing = clamp((early - late) / early, 0, 1);
      }
    }
    const hover = ctx.telemetry.last("link-hover");
    return {
      x: last.data.x,
      y: last.data.y,
      vx,
      vy,
      speed: Math.hypot(vx, vy),
      slowing,
      hoverUrl: hover?.data.phase === "enter" ? hover.data.url : void 0,
      hoverSince: hover?.ts ?? 0
    };
  },
  extract(c, ctx, s) {
    const r = c.rect;
    if (!r) return null;
    const nx = clamp(s.x, r.x, r.x + r.width);
    const ny = clamp(s.y, r.y, r.y + r.height);
    const dist = Math.hypot(nx - s.x, ny - s.y);
    const inside = dist === 0;
    const onPath = inside || s.speed > 0.05 && rayHits(s, r);
    if (dist > SCOPE_PX && !onPath) return null;
    let heading = 0;
    if (!inside && s.speed > 0.05) {
      const tx = r.x + r.width / 2 - s.x;
      const ty = r.y + r.height / 2 - s.y;
      heading = (tx * s.vx + ty * s.vy) / (Math.hypot(tx, ty) * s.speed || 1);
    }
    const toward = Math.max(0, heading);
    return [
      Math.exp(-dist / 150),
      heading,
      toward * clamp(s.speed / 1.5, 0, 1),
      onPath ? 1 : 0,
      inside ? 1 : 0,
      s.hoverUrl === c.url ? clamp((ctx.now - s.hoverSince) / 300, 0, 1) : 0,
      s.slowing * toward
    ];
  }
};
function segmentSpeed(a, b) {
  return Math.hypot(b.data.x - a.data.x, b.data.y - a.data.y) / Math.max(1, b.ts - a.ts);
}
function rayHits(s, r) {
  const pad = 8;
  const x0 = r.x - pad;
  const y0 = r.y - pad;
  const x1 = r.x + r.width + pad;
  const y1 = r.y + r.height + pad;
  const dx = s.vx * LOOKAHEAD_MS;
  const dy = s.vy * LOOKAHEAD_MS;
  let t0 = 0;
  let t1 = 1;
  const edges = [
    [-dx, s.x - x0],
    [dx, x1 - s.x],
    [-dy, s.y - y0],
    [dy, y1 - s.y]
  ];
  for (const [p, q] of edges) {
    if (p === 0) {
      if (q < 0) return false;
      continue;
    }
    const t = q / p;
    if (p < 0) t0 = Math.max(t0, t);
    else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}
var POINTER_PRIOR = {
  weights: [1.5, 0.5, 1, 1, 1, 2, 0.8],
  bias: -5,
  learningRate: 0.05
};
function createPointerPredictor(options = {}) {
  return new FeaturePredictor({
    id: options.id ?? "pointer",
    extractor: pointerKinematicsExtractor,
    horizonMs: options.horizonMs ?? 1500,
    logistic: { ...POINTER_PRIOR, ...options.logistic },
    maxCandidates: 24
  });
}

// src/predictors/hover.ts
var HoverHeuristicPredictor = class {
  id;
  consumes = ["link-hover", "link-press"];
  horizonMs = 3e3;
  dwellMs;
  hoverProbability;
  pressProbability;
  constructor(options = {}) {
    this.id = options.id ?? "hover";
    this.dwellMs = options.dwellMs ?? 200;
    this.hoverProbability = options.hoverProbability ?? 0.5;
    this.pressProbability = options.pressProbability ?? 0.9;
  }
  predict(ctx) {
    const press = ctx.telemetry.last("link-press");
    if (press && ctx.now - press.ts < 1e3) return [{ url: press.data.url, probability: this.pressProbability }];
    const hover = ctx.telemetry.last("link-hover");
    if (hover?.data.phase === "enter" && ctx.now - hover.ts >= this.dwellMs) {
      return [{ url: hover.data.url, probability: this.hoverProbability }];
    }
    return [];
  }
};

// src/combiners/hedge.ts
var HedgeCombiner = class {
  id = "hedge";
  weights = {};
  eta;
  minShare;
  constructor(options = {}) {
    this.eta = options.learningRate ?? 2;
    this.minShare = options.minShare ?? 0.02;
  }
  weight(id) {
    return this.weights[id] ?? 1;
  }
  /** Нормированные веса известных моделей. */
  shares() {
    const total = Object.values(this.weights).reduce((a, b) => a + b, 0);
    const out = {};
    for (const [id, w] of Object.entries(this.weights)) out[id] = total > 0 ? w / total : 0;
    return out;
  }
  combine(perPredictor) {
    return score(gather(perPredictor), (c) => {
      let num = 0;
      let den = 0;
      for (const [id, p] of Object.entries(c)) {
        num += this.weight(id) * p;
        den += this.weight(id);
      }
      return den > 0 ? num / den : 0;
    });
  }
  learn(examples) {
    for (const e of examples) {
      const awake = Object.entries(e.contributions);
      if (awake.length < 2) continue;
      const before = awake.reduce((sum, [id]) => sum + this.weight(id), 0);
      let after = 0;
      for (const [id, p] of awake) {
        const loss = (p - e.label) ** 2;
        this.weights[id] = this.weight(id) * Math.exp(-this.eta * loss * Math.min(e.weight, 4));
        after += this.weights[id];
      }
      const floor = this.minShare * before / awake.length;
      for (const [id] of awake) this.weights[id] = Math.max(this.weights[id] * before / after, floor);
    }
  }
  exportState() {
    return { weights: { ...this.weights } };
  }
  importState(state) {
    const s = state;
    if (s?.weights && typeof s.weights === "object") this.weights = { ...s.weights };
  }
  reset() {
    this.weights = {};
  }
};

// src/combiners/stacking.ts
var StackingCombiner = class {
  id = "stacking";
  ids;
  meta;
  constructor(options) {
    this.ids = options.predictorIds;
    this.meta = new OnlineLogisticRegression(this.ids.length * 2 + 1, {
      // Начальное приближение: итог = максимальный логит (последний признак).
      weights: [...new Array(this.ids.length * 2).fill(0), 1],
      learningRate: options.learningRate ?? 0.05,
      l2: 1e-3
    });
  }
  features(contributions) {
    const x = [];
    let best = -Infinity;
    for (const id of this.ids) {
      const p = contributions[id];
      if (p === void 0) {
        x.push(0, 0);
      } else {
        const z = logit(p) / 4;
        x.push(z, 1);
        best = Math.max(best, z * 4);
      }
    }
    x.push(Number.isFinite(best) ? best : 0);
    return x;
  }
  combine(perPredictor) {
    return score(gather(perPredictor), (c) => this.meta.predict(this.features(c)));
  }
  learn(examples) {
    for (const e of examples) {
      if (!Object.keys(e.contributions).length) continue;
      this.meta.update(this.features(e.contributions), e.label, Math.min(e.weight, 4));
    }
  }
  exportState() {
    return { ids: this.ids, meta: this.meta.exportState() };
  }
  importState(state) {
    const s = state;
    if (!s || !Array.isArray(s.ids) || s.ids.join("|") !== this.ids.join("|")) return;
    this.meta.importState(s.meta);
  }
  reset() {
    this.meta.reset();
  }
};

// extension/src/shared.ts
var MODEL_CATALOG = {
  markov: {
    title: "\u0418\u0441\u0442\u043E\u0440\u0438\u044F \u043F\u0435\u0440\u0435\u0445\u043E\u0434\u043E\u0432",
    hint: "\u041C\u0430\u0440\u043A\u043E\u0432\u0441\u043A\u0430\u044F \u043C\u043E\u0434\u0435\u043B\u044C 2-\u0433\u043E \u043F\u043E\u0440\u044F\u0434\u043A\u0430 \u043F\u043E \u043D\u0430\u0432\u0438\u0433\u0430\u0446\u0438\u0438",
    create: () => new MarkovPredictor({ order: 2 })
  },
  geometry: {
    title: "\u0413\u0435\u043E\u043C\u0435\u0442\u0440\u0438\u044F \u0441\u0441\u044B\u043B\u043E\u043A",
    hint: "\u0420\u0430\u0437\u043C\u0435\u0440 \u0438 \u043F\u043E\u043B\u043E\u0436\u0435\u043D\u0438\u0435 \u0441\u0441\u044B\u043B\u043A\u0438, \u0432\u0440\u0435\u043C\u044F \u043D\u0430 \u0441\u0442\u0440\u0430\u043D\u0438\u0446\u0435",
    create: () => createLinkGeometryPredictor()
  },
  pointer: {
    title: "\u0422\u0440\u0430\u0435\u043A\u0442\u043E\u0440\u0438\u044F \u043A\u0443\u0440\u0441\u043E\u0440\u0430",
    hint: "\u041D\u0430\u043F\u0440\u0430\u0432\u043B\u0435\u043D\u0438\u0435, \u0441\u043A\u043E\u0440\u043E\u0441\u0442\u044C \u0438 \u0437\u0430\u043C\u0435\u0434\u043B\u0435\u043D\u0438\u0435 \u043C\u044B\u0448\u0438",
    create: () => createPointerPredictor()
  },
  hover: {
    title: "\u042D\u0432\u0440\u0438\u0441\u0442\u0438\u043A\u0430 \u043D\u0430\u0432\u0435\u0434\u0435\u043D\u0438\u044F",
    hint: "\u041D\u0430\u0432\u0435\u0434\u0435\u043D\u0438\u0435 200 \u043C\u0441 \u0438\u043B\u0438 \u043D\u0430\u0436\u0430\u0442\u0438\u0435 \u2014 \u0431\u0430\u0437\u043E\u0432\u0430\u044F \u043B\u0438\u043D\u0438\u044F",
    create: () => new HoverHeuristicPredictor()
  }
};
var MODEL_KEYS = Object.keys(MODEL_CATALOG);
var COMBINERS = {
  max: { title: "\u041C\u0430\u043A\u0441\u0438\u043C\u0443\u043C", create: () => new MaxCombiner() },
  "noisy-or": { title: "Noisy-OR", create: () => new NoisyOrCombiner() },
  hedge: { title: "Hedge (\u043E\u043D\u043B\u0430\u0439\u043D-\u0432\u0435\u0441\u0430)", create: () => new HedgeCombiner() },
  stacking: { title: "\u0421\u0442\u0435\u043A\u0438\u043D\u0433 (\u043C\u0435\u0442\u0430-\u043C\u043E\u0434\u0435\u043B\u044C)", create: () => new StackingCombiner({ predictorIds: MODEL_KEYS }) }
};
var DEFAULT_SETTINGS = {
  enabled: true,
  dryRun: false,
  models: { markov: true, geometry: true, pointer: true, hover: true },
  combiner: "max",
  thrift: 2,
  mechanism: "auto",
  allowPrerender: false,
  collectDataset: false,
  collectTraces: false
};
var KEYS = {
  settings: "webprefetch.settings",
  models: "webprefetch.models",
  stats: "webprefetch.stats",
  dataset: "webprefetch.dataset",
  trails: "webprefetch.trails",
  traces: "webprefetch.traces",
  salt: "webprefetch.salt"
};
async function loadSettings() {
  const stored = (await chrome.storage.local.get(KEYS.settings))[KEYS.settings];
  return { ...DEFAULT_SETTINGS, ...stored, models: { ...DEFAULT_SETTINGS.models, ...stored?.models } };
}
function saveSettings(settings2) {
  return chrome.storage.local.set({ [KEYS.settings]: settings2 });
}

// extension/src/popup.ts
var $ = (id) => document.getElementById(id);
var ask = (message) => chrome.runtime.sendMessage(message);
var percent = (x) => `${(x * 100).toFixed(0)} %`;
var settings;
async function update(patch) {
  settings = { ...settings, ...patch };
  await saveSettings(settings);
}
function renderSettings() {
  for (const id of ["enabled", "dryRun", "allowPrerender", "collectDataset", "collectTraces"]) {
    const box = $(id);
    box.checked = settings[id];
    box.onchange = () => void update({ [id]: box.checked });
  }
  const models = $("models");
  models.replaceChildren();
  for (const key of MODEL_KEYS) {
    const row = document.createElement("label");
    row.className = "row";
    const text = document.createElement("span");
    text.textContent = MODEL_CATALOG[key].title;
    const hint = document.createElement("small");
    hint.textContent = MODEL_CATALOG[key].hint;
    text.append(hint);
    const box = document.createElement("input");
    box.type = "checkbox";
    box.checked = settings.models[key];
    box.onchange = () => void update({ models: { ...settings.models, [key]: box.checked } });
    row.append(text, box);
    models.append(row);
  }
  const combiner = $("combiner");
  combiner.replaceChildren(
    ...Object.entries(COMBINERS).map(([key, { title }]) => new Option(title, key, false, key === settings.combiner))
  );
  combiner.onchange = () => void update({ combiner: combiner.value });
  const mechanism = $("mechanism");
  mechanism.value = settings.mechanism;
  mechanism.onchange = () => void update({ mechanism: mechanism.value });
  const thrift = $("thrift");
  thrift.value = String(settings.thrift);
  $("thriftValue").textContent = String(settings.thrift);
  thrift.oninput = () => $("thriftValue").textContent = thrift.value;
  thrift.onchange = () => void update({ thrift: Number(thrift.value) });
}
async function renderStats() {
  const stats = await ask({ type: "stats" });
  if (!stats) return;
  const { summary, loads } = stats;
  const has = summary.speculations > 0;
  $("precision").textContent = has ? percent(summary.precision) : "\u2014";
  $("recall").textContent = summary.navigations ? percent(summary.recall) : "\u2014";
  $("lead").textContent = summary.hits ? `${Math.round(summary.meanLeadMs)} \u043C\u0441` : "\u2014";
  $("counts").textContent = `${summary.speculations} / ${summary.hits}`;
  const mean = (sum, n) => n > 0 ? `${Math.round(sum / n)}` : "\u2014";
  const warm = loads.prefetched + loads.prerendered;
  $("ttfb").textContent = `${mean(loads.ttfbSumPrefetched, warm)} / ${mean(loads.ttfbSumOther, loads.total - warm)} \u043C\u0441`;
  $("datasetSize").textContent = `\u0437\u0430\u043F\u0438\u0441\u0435\u0439: ${stats.datasetSize}`;
  $("tracesSize").textContent = `\u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u043E\u0432: ${stats.tracesSize}`;
  const titles = { [ENSEMBLE_ID]: "\u0410\u043D\u0441\u0430\u043C\u0431\u043B\u044C" };
  for (const key of MODEL_KEYS) titles[key] = MODEL_CATALOG[key].title;
  const rows = Object.entries(summary.models).map(([id, m]) => {
    const tr = document.createElement("tr");
    const cells = [
      titles[id] ?? id,
      percent(m.top1Accuracy),
      m.brier.toFixed(3),
      stats.shares?.[id] !== void 0 ? percent(stats.shares[id]) : "\u2014"
    ];
    tr.append(...cells.map((text) => Object.assign(document.createElement("td"), { textContent: text })));
    return tr;
  });
  if (rows.length) $("quality").replaceChildren(...rows);
}
$("export").onclick = async () => {
  const data = await ask({ type: "export" });
  const blob = new Blob([JSON.stringify(data)], { type: "application/json" });
  const a = Object.assign(document.createElement("a"), {
    href: URL.createObjectURL(blob),
    download: `webprefetch-${data.exportedAt.slice(0, 10)}.json`
  });
  a.click();
  URL.revokeObjectURL(a.href);
};
$("reset").onclick = async () => {
  if (!confirm("\u0423\u0434\u0430\u043B\u0438\u0442\u044C \u0432\u044B\u0443\u0447\u0435\u043D\u043D\u044B\u0435 \u043C\u043E\u0434\u0435\u043B\u0438, \u0441\u0442\u0430\u0442\u0438\u0441\u0442\u0438\u043A\u0443, \u0434\u0430\u0442\u0430\u0441\u0435\u0442 \u0438 \u0437\u0430\u043F\u0438\u0441\u0438 \u043F\u0440\u043E\u0441\u043C\u043E\u0442\u0440\u043E\u0432?")) return;
  await ask({ type: "reset" });
  location.reload();
};
settings = await loadSettings();
renderSettings();
await renderStats();
