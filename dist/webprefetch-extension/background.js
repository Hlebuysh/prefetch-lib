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
var ACTIONS = ["preconnect", "prefetch", "prerender"];
function emptyMetrics() {
  return {
    views: 0,
    navigations: 0,
    speculations: { preconnect: 0, prefetch: 0, prerender: 0 },
    hits: { preconnect: 0, prefetch: 0, prerender: 0 },
    leadMsSum: 0,
    models: {}
  };
}
function emptyModel() {
  return { weight: 0, brierSum: 0, logLossSum: 0, ranked: 0, top1: 0 };
}
function mergeMetrics(a, b) {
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
      const t = out.models[id] ??= emptyModel();
      t.weight += m.weight;
      t.brierSum += m.brierSum;
      t.logLossSum += m.logLossSum;
      t.ranked += m.ranked;
      t.top1 += m.top1;
    }
  }
  return out;
}
function summarize(m) {
  const speculations = m.speculations.prefetch + m.speculations.prerender;
  const hits = m.hits.prefetch + m.hits.prerender;
  const ratio = (a, b) => b > 0 ? a / b : 0;
  const models = {};
  for (const [id, x] of Object.entries(m.models)) {
    models[id] = {
      examples: x.weight,
      brier: ratio(x.brierSum, x.weight),
      logLoss: ratio(x.logLossSum, x.weight),
      top1Accuracy: ratio(x.top1, x.ranked)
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
    models
  };
}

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

// src/core/registry.ts
var ModelRegistry = class {
  predictors = /* @__PURE__ */ new Map();
  disabled = /* @__PURE__ */ new Set();
  /** Состояния моделей, которых сейчас нет в реестре. */
  parked = {};
  combinerImpl;
  store;
  storageKey;
  constructor(options = {}) {
    this.combinerImpl = options.combiner ?? new MaxCombiner();
    this.store = options.store;
    this.storageKey = options.storageKey ?? "webprefetch.models";
    for (const p of options.predictors ?? []) this.register(p);
  }
  // ── состав моделей ──
  register(predictor) {
    if (this.predictors.has(predictor.id)) throw new Error(`\u043C\u043E\u0434\u0435\u043B\u044C \xAB${predictor.id}\xBB \u0443\u0436\u0435 \u0437\u0430\u0440\u0435\u0433\u0438\u0441\u0442\u0440\u0438\u0440\u043E\u0432\u0430\u043D\u0430`);
    this.predictors.set(predictor.id, predictor);
    if (predictor.id in this.parked) {
      predictor.importState?.(this.parked[predictor.id]);
      delete this.parked[predictor.id];
    }
    return this;
  }
  unregister(id) {
    const p = this.predictors.get(id);
    if (!p) return false;
    if (p.exportState) this.parked[id] = p.exportState();
    this.predictors.delete(id);
    this.disabled.delete(id);
    return true;
  }
  /** Горячая замена: новая реализация занимает место модели с тем же id. */
  replace(predictor, options = {}) {
    this.unregister(predictor.id);
    if (!options.keepState) delete this.parked[predictor.id];
    return this.register(predictor);
  }
  setEnabled(id, enabled) {
    if (enabled) this.disabled.delete(id);
    else this.disabled.add(id);
  }
  get(id) {
    return this.predictors.get(id);
  }
  list() {
    return [...this.predictors.values()];
  }
  get combiner() {
    return this.combinerImpl;
  }
  setCombiner(combiner) {
    this.combinerImpl = combiner;
  }
  /** Объединение `consumes` включённых моделей — какие сенсоры нужны. */
  requiredTelemetry() {
    const kinds = /* @__PURE__ */ new Set();
    for (const p of this.active()) for (const k of p.consumes ?? []) kinds.add(k);
    return kinds;
  }
  *active() {
    for (const p of this.predictors.values()) if (!this.disabled.has(p.id)) yield p;
  }
  // ── работа конвейера ──
  observe(event) {
    for (const p of this.active()) {
      if (!p.observe) continue;
      if (p.consumes && !p.consumes.includes(event.kind)) continue;
      guarded(p.id, () => p.observe(event));
    }
  }
  predict(ctx) {
    const perPredictor = /* @__PURE__ */ new Map();
    for (const p of this.active()) {
      const predictions = guarded(p.id, () => p.predict(ctx)) ?? [];
      if (predictions.length) perPredictor.set(p.id, predictions);
    }
    return { perPredictor, scored: this.combinerImpl.combine(perPredictor) };
  }
  learn(feedback) {
    for (const p of this.active()) {
      const examples = feedback.examples[p.id];
      if (p.learn && examples?.length) guarded(p.id, () => p.learn(examples));
    }
    if (this.combinerImpl.learn && feedback.combined.length) {
      guarded(this.combinerImpl.id, () => this.combinerImpl.learn(feedback.combined));
    }
  }
  // ── состояние ──
  exportState() {
    const predictors = { ...this.parked };
    for (const p of this.predictors.values()) if (p.exportState) predictors[p.id] = p.exportState();
    const snapshot = { version: 1, predictors };
    if (this.combinerImpl.exportState) {
      snapshot.combiner = { id: this.combinerImpl.id, state: this.combinerImpl.exportState() };
    }
    return snapshot;
  }
  importState(snapshot) {
    const s = snapshot;
    if (!s || s.version !== 1 || !s.predictors) return;
    this.parked = {};
    for (const [id, state] of Object.entries(s.predictors)) {
      const p = this.predictors.get(id);
      if (p) guarded(id, () => p.importState?.(state));
      else this.parked[id] = state;
    }
    if (s.combiner && s.combiner.id === this.combinerImpl.id) {
      guarded(s.combiner.id, () => this.combinerImpl.importState?.(s.combiner.state));
    }
  }
  async load() {
    if (!this.store) return;
    this.importState(await this.store.load(this.storageKey));
  }
  save() {
    return this.store?.save(this.storageKey, this.exportState());
  }
  reset() {
    this.parked = {};
    for (const p of this.predictors.values()) p.reset?.();
    this.combinerImpl.reset?.();
  }
};
function guarded(id, fn) {
  try {
    return fn();
  } catch (error) {
    console.warn(`[webprefetch] \u043C\u043E\u0434\u0443\u043B\u044C \xAB${id}\xBB \u0437\u0430\u0432\u0435\u0440\u0448\u0438\u043B\u0441\u044F \u0441 \u043E\u0448\u0438\u0431\u043A\u043E\u0439`, error);
    return void 0;
  }
}

// src/core/url.ts
var TRACKING_PARAMS = /^(utm_\w+|gclid|fbclid|yclid|ysclid|msclkid|_openstat|mc_[ce]id)$/i;
function normalizeUrl(url, base) {
  let u;
  try {
    u = new URL(url, base);
  } catch {
    return url;
  }
  u.hash = "";
  const params = [...u.searchParams.entries()].filter(([k]) => !TRACKING_PARAMS.test(k));
  params.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
  u.search = new URLSearchParams(params).toString();
  return u.toString();
}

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

// src/recording/trace.ts
async function anonymizeView(view, salt2) {
  const cache = /* @__PURE__ */ new Map();
  const hash = (value) => {
    let promise = cache.get(value);
    if (!promise) cache.set(value, promise = digest(`${salt2}
${value}`));
    return promise;
  };
  const originOf = (url2) => {
    try {
      return new URL(url2).origin;
    } catch {
      return url2;
    }
  };
  const [url, origin, trail, links, outcomeUrl] = await Promise.all([
    hash(view.url),
    hash(originOf(view.url)),
    Promise.all(view.trail.map(hash)),
    Promise.all(view.links.map(async (l) => ({ ...l, url: await hash(l.url), origin: await hash(originOf(l.url)) }))),
    view.outcome.url === null ? Promise.resolve(null) : hash(view.outcome.url)
  ]);
  return { ...view, url, origin, trail, links, outcome: { ...view.outcome, url: outcomeUrl } };
}
async function digest(text) {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let binary = "";
  for (const b of bytes.subarray(0, 12)) binary += String.fromCharCode(b);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_");
}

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
function buildRegistry(settings2, store) {
  const registry2 = new ModelRegistry({
    predictors: MODEL_KEYS.map((key) => MODEL_CATALOG[key].create()),
    combiner: COMBINERS[settings2.combiner].create(),
    store,
    storageKey: KEYS.models
  });
  for (const key of MODEL_KEYS) registry2.setEnabled(key, settings2.models[key]);
  return registry2;
}

// extension/src/traces.ts
var TraceStore = class _TraceStore {
  static CHUNK = 100;
  area;
  prefix;
  maxChunks;
  meta = { chunks: [], next: 0, total: 0 };
  /** Номер открытой порции, в которую идут новые записи. */
  openId = null;
  /** Порции в памяти: открытая и изменённые с последнего сохранения. */
  loaded = /* @__PURE__ */ new Map();
  dirty = /* @__PURE__ */ new Set();
  metaDirty = false;
  constructor(area, options = {}) {
    this.area = area;
    this.prefix = options.prefix ?? "webprefetch.traces";
    this.maxChunks = options.maxChunks ?? 300;
  }
  get size() {
    return this.meta.total;
  }
  key(id) {
    return `${this.prefix}.${id}`;
  }
  async load() {
    const metaKey = this.key("meta");
    this.meta = (await this.area.get(metaKey))[metaKey] ?? { chunks: [], next: 0, total: 0 };
    this.loaded.clear();
    this.dirty.clear();
    this.metaDirty = false;
    this.openId = null;
    const last = this.meta.chunks[this.meta.chunks.length - 1];
    if (last === void 0) return;
    const items = (await this.area.get(this.key(last)))[this.key(last)] ?? [];
    if (items.length < _TraceStore.CHUNK) {
      this.openId = last;
      this.loaded.set(last, items);
    }
  }
  /** Добавить запись; возвращает ссылку на неё для последующего дополнения. */
  add(trace) {
    if (this.openId === null) {
      this.openId = this.meta.next++;
      this.loaded.set(this.openId, []);
      this.meta.chunks.push(this.openId);
    }
    const chunk = this.openId;
    const items = this.loaded.get(chunk);
    const index = items.push(trace) - 1;
    this.dirty.add(chunk);
    this.meta.total += 1;
    this.metaDirty = true;
    if (items.length >= _TraceStore.CHUNK) this.openId = null;
    return { chunk, index };
  }
  /** Дополнить сохранённую запись (например, временем загрузки следующей страницы). */
  async patch(ref, patch) {
    const inMemory = this.loaded.get(ref.chunk);
    if (inMemory) {
      if (!inMemory[ref.index]) return;
      Object.assign(inMemory[ref.index], patch);
      this.dirty.add(ref.chunk);
      return;
    }
    const key = this.key(ref.chunk);
    const items = (await this.area.get(key))[key];
    if (!items?.[ref.index]) return;
    Object.assign(items[ref.index], patch);
    await this.area.set({ [key]: items });
  }
  async save() {
    const items = {};
    const evicted = [];
    while (this.meta.chunks.length > this.maxChunks) {
      const id = this.meta.chunks.shift();
      evicted.push(this.key(id));
      this.loaded.delete(id);
      this.dirty.delete(id);
      this.meta.total -= _TraceStore.CHUNK;
      this.metaDirty = true;
    }
    for (const id of this.dirty) items[this.key(id)] = this.loaded.get(id);
    if (this.metaDirty) items[this.key("meta")] = this.meta;
    this.dirty.clear();
    this.metaDirty = false;
    for (const id of [...this.loaded.keys()]) if (id !== this.openId) this.loaded.delete(id);
    if (Object.keys(items).length) await this.area.set(items);
    if (evicted.length) await this.area.remove(evicted);
  }
  /** Все записи, от старых к новым. */
  async all() {
    await this.save();
    const keys = this.meta.chunks.map((id) => this.key(id));
    if (!keys.length) return [];
    const stored = await this.area.get(keys);
    return keys.flatMap((key) => stored[key] ?? []);
  }
  async clear() {
    const keys = [...this.meta.chunks.map((id) => this.key(id)), this.key("meta")];
    this.meta = { chunks: [], next: this.meta.next, total: 0 };
    this.openId = null;
    this.loaded.clear();
    this.dirty.clear();
    this.metaDirty = false;
    await this.area.remove(keys);
  }
};

// extension/src/background.ts
var MAX_TRAIL = 8;
var MAX_DATASET = 500;
var SAVE_DELAY_MS = 2e3;
var FRESH_START = /* @__PURE__ */ new Set(["typed", "auto_bookmark", "generated", "keyword", "keyword_generated", "start_page"]);
var emptyLoads = () => ({ total: 0, prefetched: 0, prerendered: 0, ttfbSumPrefetched: 0, ttfbSumOther: 0 });
var chromeStore = {
  load: async (key) => (await chrome.storage.local.get(key))[key],
  save: (key, value) => chrome.storage.local.set({ [key]: value })
};
var settings;
var registry;
var stats = { metrics: emptyMetrics(), loads: emptyLoads() };
var dataset = [];
var trails = {};
var saveTimer;
var traces = new TraceStore(chrome.storage.local, { prefix: KEYS.traces });
var salt = "";
var awaitingLoad = /* @__PURE__ */ new Map();
var ready = init();
async function init() {
  settings = await loadSettings();
  registry = buildRegistry(settings, chromeStore);
  await registry.load();
  const stored = await chrome.storage.local.get([KEYS.stats, KEYS.dataset]);
  const s = stored[KEYS.stats];
  stats = { metrics: mergeMetrics(emptyMetrics(), s?.metrics ?? emptyMetrics()), loads: { ...emptyLoads(), ...s?.loads } };
  dataset = stored[KEYS.dataset] ?? [];
  trails = (await chrome.storage.session.get(KEYS.trails))[KEYS.trails] ?? {};
  await traces.load();
  salt = (await chrome.storage.local.get(KEYS.salt))[KEYS.salt] ?? "";
  if (!salt) {
    salt = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24))));
    await chrome.storage.local.set({ [KEYS.salt]: salt });
  }
}
function scheduleSave() {
  if (saveTimer !== void 0) return;
  saveTimer = setTimeout(() => {
    saveTimer = void 0;
    void save();
  }, SAVE_DELAY_MS);
}
async function save() {
  await registry.save();
  await chrome.storage.local.set({ [KEYS.stats]: stats, [KEYS.dataset]: dataset });
  await traces.save();
}
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !(KEYS.settings in changes)) return;
  ready = ready.then(async () => {
    await registry.save();
    settings = await loadSettings();
    registry = buildRegistry(settings, chromeStore);
    await registry.load();
  });
});
async function onNavigation(tabId, rawUrl, type, fresh) {
  if (!/^https?:/.test(rawUrl)) return;
  await ready;
  const url = normalizeUrl(rawUrl);
  const key = String(tabId);
  const history = fresh ? [] : trails[key] ?? [];
  if (history[history.length - 1] === url) return;
  registry.observe({ kind: "navigation", ts: Date.now(), data: { url, type, trail: history.slice() } });
  trails[key] = [...history, url].slice(-MAX_TRAIL);
  void chrome.storage.session.set({ [KEYS.trails]: trails });
  scheduleSave();
}
chrome.webNavigation.onCommitted.addListener((details) => {
  if (details.frameId !== 0 || details.transitionType === "reload") return;
  const traverse = details.transitionQualifiers.includes("forward_back");
  void onNavigation(details.tabId, details.url, traverse ? "traverse" : "load", FRESH_START.has(details.transitionType));
});
chrome.webNavigation.onHistoryStateUpdated.addListener((details) => {
  if (details.frameId === 0) void onNavigation(details.tabId, details.url, "push", false);
});
chrome.tabs.onRemoved.addListener((tabId) => {
  void ready.then(() => {
    delete trails[String(tabId)];
    void chrome.storage.session.set({ [KEYS.trails]: trails });
  });
});
async function handle(message, sender) {
  await ready;
  switch (message.type) {
    case "hello": {
      const response = {
        settings,
        snapshot: registry.exportState(),
        trail: sender.tab?.id !== void 0 ? trails[String(sender.tab.id)] ?? [] : []
      };
      return response;
    }
    case "feedback": {
      registry.learn(message.feedback);
      stats.metrics = mergeMetrics(stats.metrics, message.metrics);
      if (settings.collectDataset) {
        dataset.push(message.feedback);
        if (dataset.length > MAX_DATASET) dataset.splice(0, dataset.length - MAX_DATASET);
      }
      scheduleSave();
      return true;
    }
    case "trace": {
      if (!settings.collectTraces) return false;
      const enabled = Object.entries(settings.models).filter(([, on]) => on).map(([key]) => key);
      const config = { models: enabled, combiner: settings.combiner, thrift: settings.thrift, dryRun: settings.dryRun, mechanism: settings.mechanism };
      const ref = anonymizeView(message.view, salt).then((view) => traces.add({ ...view, config }));
      const tabId = sender.tab?.id;
      if (tabId !== void 0 && message.view.outcome.url !== null) awaitingLoad.set(tabId, { url: message.view.outcome.url, ref });
      await ref;
      scheduleSave();
      return true;
    }
    case "page-load": {
      const tabId = sender.tab?.id;
      const awaiting = tabId === void 0 ? void 0 : awaitingLoad.get(tabId);
      if (awaiting && tabId !== void 0) {
        awaitingLoad.delete(tabId);
        const { prefetched: prefetched2, prerendered: prerendered2, ttfbMs: ttfbMs2 } = message.report;
        if (awaiting.url === message.report.url) await traces.patch(await awaiting.ref, { load: { prefetched: prefetched2, prerendered: prerendered2, ttfbMs: ttfbMs2 } });
        scheduleSave();
      }
      const { loads } = stats;
      const { prefetched, prerendered, ttfbMs } = message.report;
      loads.total += 1;
      if (prerendered) loads.prerendered += 1;
      if (prefetched || prerendered) {
        loads.prefetched += prefetched ? 1 : 0;
        loads.ttfbSumPrefetched += ttfbMs;
      } else {
        loads.ttfbSumOther += ttfbMs;
      }
      scheduleSave();
      return true;
    }
    case "stats": {
      const combiner = registry.combiner;
      const markov = registry.get("markov");
      const response = {
        summary: summarize(stats.metrics),
        loads: stats.loads,
        shares: combiner instanceof HedgeCombiner ? combiner.shares() : void 0,
        datasetSize: dataset.length,
        tracesSize: traces.size,
        markovContexts: markov instanceof MarkovPredictor ? markov.size : 0
      };
      return response;
    }
    case "export": {
      const response = {
        exportedAt: (/* @__PURE__ */ new Date()).toISOString(),
        settings,
        models: registry.exportState(),
        metrics: stats.metrics,
        loads: stats.loads,
        dataset,
        traces: await traces.all()
      };
      return response;
    }
    case "reset": {
      registry.reset();
      stats = { metrics: emptyMetrics(), loads: emptyLoads() };
      dataset = [];
      awaitingLoad.clear();
      await traces.clear();
      await save();
      return true;
    }
  }
}
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;
  handle(message, sender).then(sendResponse, (error) => {
    console.warn("[webprefetch] \u043E\u0448\u0438\u0431\u043A\u0430 \u043E\u0431\u0440\u0430\u0431\u043E\u0442\u043A\u0438 \u0441\u043E\u043E\u0431\u0449\u0435\u043D\u0438\u044F", error);
    sendResponse(void 0);
  });
  return true;
});
