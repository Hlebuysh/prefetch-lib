"use strict";
(() => {
  // src/core/feedback.ts
  var RoundLog = class {
    recent = [];
    reservoir = [];
    evicted = 0;
    recentSize;
    sampledSize;
    random;
    constructor(options = {}) {
      this.recentSize = options.recent ?? 8;
      this.sampledSize = options.sampled ?? 8;
      this.random = options.random ?? Math.random;
    }
    get lastTs() {
      return this.recent.length ? this.recent[this.recent.length - 1].ts : -Infinity;
    }
    push(round) {
      this.recent.push(round);
      if (this.recent.length <= this.recentSize) return;
      const old = this.recent.shift();
      this.evicted += 1;
      if (this.reservoir.length < this.sampledSize) {
        this.reservoir.push(old);
      } else {
        const j = Math.floor(this.random() * this.evicted);
        if (j < this.sampledSize) this.reservoir[j] = old;
      }
    }
    rounds() {
      return [...this.reservoir, ...this.recent].sort((a, b) => a.ts - b.ts);
    }
    clear() {
      this.recent.length = 0;
      this.reservoir.length = 0;
      this.evicted = 0;
    }
  };
  function labelRounds(rounds, outcome, options = {}) {
    const k = options.negativesPerRound ?? 6;
    const random = options.random ?? Math.random;
    const examples = {};
    const combined = [];
    for (const round of rounds) {
      const leadMs = Math.max(0, outcome.ts - round.ts);
      for (const [id, predictions] of round.perPredictor) {
        const horizon = options.horizons?.get(id) ?? Infinity;
        const target = leadMs <= horizon ? outcome.url : null;
        const out = examples[id] ??= [];
        const negatives2 = [];
        let found2 = false;
        for (const p of predictions) {
          if (p.url === target) {
            found2 = true;
            out.push({ url: p.url, probability: p.probability, features: p.features, label: 1, weight: 1, leadMs });
          } else {
            negatives2.push(p);
          }
        }
        if (target !== null && !found2) out.push({ url: target, probability: 0, label: 1, weight: 1, leadMs });
        for (const [p, weight] of sample(negatives2, k, random)) {
          out.push({ url: p.url, probability: p.probability, features: p.features, label: 0, weight, leadMs });
        }
      }
      if (!round.scored.length) continue;
      const negatives = [];
      let found = false;
      for (const s of round.scored) {
        if (s.url === outcome.url) {
          found = true;
          combined.push({ url: s.url, probability: s.probability, label: 1, weight: 1, contributions: s.contributions });
        } else {
          negatives.push(s);
        }
      }
      if (outcome.url !== null && !found) combined.push({ url: outcome.url, probability: 0, label: 1, weight: 1, contributions: {} });
      for (const [s, weight] of sample(negatives, k, random)) {
        combined.push({ url: s.url, probability: s.probability, label: 0, weight, contributions: s.contributions });
      }
    }
    return { outcome, examples, combined };
  }
  function sample(items, k, random) {
    const n = items.length;
    if (n <= k) return items.map((item) => [item, 1]);
    for (let i = 0; i < k; i++) {
      const j = i + Math.floor(random() * (n - i));
      [items[i], items[j]] = [items[j], items[i]];
    }
    return items.slice(0, k).map((item) => [item, n / k]);
  }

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
  function logLoss(p, label) {
    const q = clamp(p, EPS, 1 - EPS);
    return label === 1 ? -Math.log(q) : -Math.log(1 - q);
  }

  // src/core/metrics.ts
  var ENSEMBLE_ID = "@ensemble";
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
  var Metrics = class {
    data = emptyMetrics();
    recordSpeculation(action) {
      this.data.speculations[action] += 1;
    }
    /** Учесть завершённый просмотр: исход, журнал тактов и выполненные спекуляции. */
    recordView(feedback, rounds, ledger) {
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
    recordCalibration(id, examples) {
      if (!examples.length) return;
      const m = this.data.models[id] ??= emptyModel();
      for (const e of examples) {
        m.weight += e.weight;
        m.brierSum += e.weight * (e.probability - e.label) ** 2;
        m.logLossSum += e.weight * logLoss(e.probability, e.label);
      }
    }
    /** Top-1: совпал ли самый вероятный кандидат модели в последнем такте с переходом. */
    recordRanking(rounds, actual) {
      const judged = /* @__PURE__ */ new Set();
      const judge = (id, items) => {
        if (judged.has(id) || !items.length) return;
        judged.add(id);
        const m = this.data.models[id] ??= emptyModel();
        const best = items.reduce((a, b) => b.probability > a.probability ? b : a);
        m.ranked += 1;
        if (best.url === actual) m.top1 += 1;
      };
      for (let i = rounds.length - 1; i >= 0; i--) {
        for (const [id, predictions] of rounds[i].perPredictor) judge(id, predictions);
        judge(ENSEMBLE_ID, rounds[i].scored);
      }
    }
    snapshot() {
      return mergeMetrics(this.data, emptyMetrics());
    }
    /** Вернуть накопленное и обнулить — для передачи приращений в другой контекст. */
    drain() {
      const out = this.data;
      this.data = emptyMetrics();
      return out;
    }
  };

  // src/core/telemetry.ts
  var TelemetryBus = class {
    buffers = /* @__PURE__ */ new Map();
    capacity;
    constructor(capacity = 64) {
      this.capacity = capacity;
    }
    push(event) {
      let buf = this.buffers.get(event.kind);
      if (!buf) this.buffers.set(event.kind, buf = []);
      buf.push(event);
      if (buf.length > this.capacity) buf.shift();
    }
    last(kind) {
      const buf = this.buffers.get(kind);
      return buf?.[buf.length - 1];
    }
    since(kind, fromTs) {
      const buf = this.buffers.get(kind);
      if (!buf) return [];
      let i = buf.length;
      while (i > 0 && buf[i - 1].ts >= fromTs) i--;
      return buf.slice(i);
    }
    clear(kind) {
      if (kind) this.buffers.delete(kind);
      else this.buffers.clear();
    }
  };

  // src/core/engine.ts
  var CORE_KINDS = ["navigation", "link-click", "lifecycle"];
  var systemClock = {
    now: () => Date.now(),
    setTimeout: (fn, ms) => setTimeout(fn, ms),
    clearTimeout: (handle) => clearTimeout(handle)
  };
  var PrefetchEngine = class {
    registry;
    metrics = new Metrics();
    telemetry = new TelemetryBus();
    policy;
    executor;
    sensors;
    extraTelemetry;
    candidates;
    environment;
    viewport;
    clock;
    random;
    minTickIntervalMs;
    roundSpacingMs;
    negativesPerRound;
    learnLocally;
    activityWindowMs;
    dryRun;
    rounds;
    running = /* @__PURE__ */ new Set();
    listeners = /* @__PURE__ */ new Map();
    view;
    started = false;
    timer;
    reopenTimer;
    lastTickTs = -Infinity;
    lastActivityTs = -Infinity;
    constructor(options) {
      this.registry = options.registry;
      this.policy = options.policy;
      this.executor = options.executor;
      this.sensors = options.sensors ?? [];
      this.extraTelemetry = options.telemetry ?? [];
      this.candidates = options.candidates;
      this.environment = options.environment ?? (() => ({ saveData: false, visible: true }));
      this.viewport = options.viewport ?? (() => ({ width: 0, height: 0 }));
      this.clock = options.clock ?? systemClock;
      this.random = options.random ?? Math.random;
      this.minTickIntervalMs = options.minTickIntervalMs ?? 100;
      this.roundSpacingMs = options.roundSpacingMs ?? 150;
      this.negativesPerRound = options.negativesPerRound ?? 6;
      this.learnLocally = options.learnLocally ?? true;
      this.activityWindowMs = options.activityWindowMs ?? 1500;
      this.dryRun = options.dryRun ?? false;
      this.rounds = new RoundLog({ random: this.random });
    }
    /** Подписка на события движка; возвращает функцию отписки. */
    on(type, listener) {
      let set = this.listeners.get(type);
      if (!set) this.listeners.set(type, set = /* @__PURE__ */ new Set());
      const entry = listener;
      set.add(entry);
      return () => void set.delete(entry);
    }
    fire(type, payload) {
      this.listeners.get(type)?.forEach((listener) => listener(payload));
    }
    /** Загрузить состояние моделей и включить сенсоры. */
    async start() {
      if (this.started) return;
      this.started = true;
      await this.registry.load();
      this.candidates?.start?.();
      this.syncSensors();
    }
    stop() {
      if (!this.started) return;
      this.started = false;
      this.clock.clearTimeout(this.timer);
      this.clock.clearTimeout(this.reopenTimer);
      this.timer = this.reopenTimer = void 0;
      for (const sensor of this.running) sensor.stop();
      this.running.clear();
      this.candidates?.stop?.();
      this.executor.reset();
      void this.registry.save();
    }
    /**
     * Привести набор работающих сенсоров в соответствие с потребностями моделей.
     * Вызывается при старте и после изменения состава моделей: сенсор, данные
     * которого никому не нужны, не работает и не тратит ресурсы страницы.
     */
    syncSensors() {
      if (!this.started) return;
      const needed = this.registry.requiredTelemetry();
      for (const kind of [...CORE_KINDS, ...this.extraTelemetry]) needed.add(kind);
      for (const sensor of this.sensors) {
        const wanted = sensor.produces.some((kind) => needed.has(kind));
        if (wanted && !this.running.has(sensor)) {
          this.running.add(sensor);
          sensor.start((kind, data, ts) => this.emit(kind, data, ts));
        } else if (!wanted && this.running.has(sensor)) {
          this.running.delete(sensor);
          sensor.stop();
        }
      }
    }
    /** Подать событие телеметрии вручную (тесты, симуляция, собственные источники). */
    emit(kind, data, ts = this.clock.now()) {
      this.handle({ kind, ts, data });
    }
    handle(event) {
      this.telemetry.push(event);
      this.registry.observe(event);
      this.fire("telemetry", event);
      switch (event.kind) {
        case "navigation": {
          const { url, trail } = event.data;
          const changed = !this.view || this.view.url !== url;
          if (this.view && !this.view.resolved && changed) this.resolve(url, event.ts);
          if (changed || this.view.resolved) this.openView(url, [...trail, url], event.ts);
          break;
        }
        case "link-click": {
          const view = this.view;
          if (view && !view.resolved && event.data.url !== view.url) {
            this.resolve(event.data.url, event.ts);
            this.reopenTimer = this.clock.setTimeout(() => {
              if (this.view === view) this.openView(view.url, view.history, this.clock.now());
            }, 1e3);
          }
          break;
        }
        case "lifecycle": {
          if (event.data.phase === "pagehide" && this.view && !this.view.resolved) this.resolve(null, event.ts);
          if (event.data.phase !== "visible") void this.registry.save();
          return;
        }
      }
      this.lastActivityTs = this.clock.now();
      this.schedule();
    }
    openView(url, history2, ts) {
      this.clock.clearTimeout(this.reopenTimer);
      this.reopenTimer = void 0;
      this.executor.reset();
      this.rounds.clear();
      this.telemetry.clear("link-press");
      this.view = { url, history: history2, startTs: ts, resolved: false, ledger: /* @__PURE__ */ new Map() };
    }
    schedule() {
      if (this.timer !== void 0 || !this.started) return;
      const wait = Math.max(0, this.lastTickTs + this.minTickIntervalMs - this.clock.now());
      this.timer = this.clock.setTimeout(() => {
        this.timer = void 0;
        this.tick();
        if (this.clock.now() - this.lastActivityTs < this.activityWindowMs) this.schedule();
      }, wait);
    }
    /** Один такт конвейера: предсказание → объединение → решение → исполнение. */
    tick() {
      const view = this.view;
      if (!view) return void 0;
      const now = this.clock.now();
      this.lastTickTs = now;
      const ctx = {
        now,
        url: view.url,
        history: view.history,
        dwellMs: now - view.startTs,
        viewport: this.viewport(),
        candidates: (this.candidates?.collect() ?? []).filter((c) => c.url !== view.url),
        telemetry: this.telemetry
      };
      const { perPredictor, scored } = this.registry.predict(ctx);
      if (!view.resolved && now - this.rounds.lastTs >= this.roundSpacingMs) {
        this.rounds.push({ ts: now, perPredictor, scored });
      }
      const active = /* @__PURE__ */ new Map();
      for (const [url, record] of view.ledger) active.set(url, record.action);
      const decisions = view.resolved ? [] : this.policy.decide(scored, { ...this.environment(), pageUrl: view.url }, active);
      for (const d of decisions) {
        view.ledger.set(d.url, { action: d.action, ts: now, probability: d.probability });
        this.metrics.recordSpeculation(d.action);
      }
      if (decisions.length && !this.dryRun) this.executor.execute(decisions);
      const report = { ts: now, scored, decisions };
      this.fire("round", report);
      return report;
    }
    /** Зафиксировать исход просмотра, разметить такты и обучить модели. */
    resolve(url, ts) {
      const view = this.view;
      view.resolved = true;
      const rounds = this.rounds.rounds();
      const horizons = /* @__PURE__ */ new Map();
      for (const p of this.registry.list()) if (p.horizonMs !== void 0) horizons.set(p.id, p.horizonMs);
      const feedback = labelRounds(
        rounds,
        { pageUrl: view.url, url, ts },
        { horizons, negativesPerRound: this.negativesPerRound, random: this.random }
      );
      this.metrics.recordView(feedback, rounds, view.ledger);
      this.rounds.clear();
      if (this.learnLocally) this.registry.learn(feedback);
      this.fire("feedback", feedback);
    }
  };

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
  var UNSAFE_PATH = /(log|sign)[-_]?out|logoff|delete|remove|destroy|unsubscribe|add[-_]?to[-_]?cart|\/cart\/add|checkout|\/pay(ment)?\b/i;
  var NON_DOCUMENT_EXT = /\.(zip|rar|7z|gz|exe|msi|dmg|apk|pdf|docx?|xlsx?|pptx?|mp[34]|avi|mov|mkv|iso)$/i;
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
  function sameOrigin(a, b) {
    try {
      return new URL(a).origin === new URL(b).origin;
    } catch {
      return false;
    }
  }
  function isPrefetchable(url, pageUrl) {
    let u;
    try {
      u = new URL(url);
    } catch {
      return false;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    if (url === pageUrl) return false;
    if (NON_DOCUMENT_EXT.test(u.pathname)) return false;
    return !UNSAFE_PATH.test(u.pathname + u.search);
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
    learnTransition(history2, next) {
      for (let o = 1; o <= Math.min(this.order, history2.length); o++) {
        const key = history2.slice(-o).join(SEP);
        const row = this.counts[key] ??= {};
        if (this.decay < 1) for (const u of Object.keys(row)) row[u] *= this.decay;
        row[next] = (row[next] ?? 0) + 1;
      }
      if (this.size > this.maxContexts) this.prune();
    }
    predict(ctx) {
      const history2 = ctx.history;
      for (let o = Math.min(this.order, history2.length); o >= 1; o--) {
        const row = this.counts[history2.slice(-o).join(SEP)];
        if (!row) continue;
        const total = Object.values(row).reduce((a, b) => a + b, 0);
        if (total < this.minSupport && o > 1) continue;
        const current = history2[history2.length - 1];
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

  // src/policy/policy.ts
  var RANK = { preconnect: 1, prefetch: 2, prerender: 3 };
  var LOWER = { prerender: "prefetch", prefetch: "preconnect", preconnect: null };
  var NETWORK_RANK = { "slow-2g": 0, "2g": 1, "3g": 2, "4g": 3 };
  var DEFAULT_LIMITS = { preconnect: 4, prefetch: 6, prerender: 1 };
  function decideWithGuards(scored, env, active, choose, options = {}) {
    if (env.saveData || !env.visible) return [];
    const minNet = NETWORK_RANK[options.minEffectiveType ?? "3g"];
    if (env.effectiveType && NETWORK_RANK[env.effectiveType] < minNet) return [];
    const allowed = new Set(options.actions ?? ["preconnect", "prefetch"]);
    const limits = { ...DEFAULT_LIMITS, ...options.limits };
    const used = { preconnect: 0, prefetch: 0, prerender: 0 };
    const warmOrigins = /* @__PURE__ */ new Set();
    for (const [url, action] of active) {
      used[action] += 1;
      warmOrigins.add(originOf(url));
    }
    warmOrigins.add(originOf(env.pageUrl));
    const decisions = [];
    const ordered = [...scored].sort((a, b) => b.probability - a.probability);
    for (const s of ordered) {
      if (!isPrefetchable(s.url, env.pageUrl)) continue;
      if (options.filter && !options.filter(s.url)) continue;
      let action = choose(s.probability, env);
      if (action && (options.sameOriginOnly ?? true) && !sameOrigin(s.url, env.pageUrl)) action = "preconnect";
      while (action && (!allowed.has(action) || used[action] >= limits[action])) action = LOWER[action];
      if (!action) continue;
      const current = active.get(s.url);
      if (current && RANK[current] >= RANK[action]) continue;
      if (action === "preconnect") {
        if (warmOrigins.has(originOf(s.url))) continue;
      }
      warmOrigins.add(originOf(s.url));
      used[action] += 1;
      decisions.push({ url: s.url, action, probability: s.probability });
    }
    return decisions;
  }
  function originOf(url) {
    try {
      return new URL(url).origin;
    } catch {
      return url;
    }
  }
  var DEFAULT_ECONOMICS = {
    preconnect: { benefitMs: 100, costKb: 2 },
    prefetch: { benefitMs: 400, costKb: 35 },
    prerender: { benefitMs: 1500, costKb: 2400 }
  };
  var UtilityPolicy = class {
    economics;
    thrift;
    defaultDownlink;
    guards;
    constructor(options = {}) {
      this.economics = {
        preconnect: { ...DEFAULT_ECONOMICS.preconnect, ...options.economics?.preconnect },
        prefetch: { ...DEFAULT_ECONOMICS.prefetch, ...options.economics?.prefetch },
        prerender: { ...DEFAULT_ECONOMICS.prerender, ...options.economics?.prerender }
      };
      this.thrift = options.thrift ?? 2;
      this.defaultDownlink = options.defaultDownlinkMbps ?? 10;
      this.guards = options;
    }
    /** Цена килобайта λ в текущих условиях, мс/КБ. */
    kbPriceMs(env) {
      const downlink = env.downlinkMbps && env.downlinkMbps > 0 ? env.downlinkMbps : this.defaultDownlink;
      return this.thrift * 8 / downlink;
    }
    /** Ожидаемая полезность действия, мс. */
    utility(action, probability, env) {
      const { benefitMs, costKb } = this.economics[action];
      return probability * benefitMs - (1 - probability) * this.kbPriceMs(env) * costKb;
    }
    /** Порог вероятности p*, выше которого действие окупается. */
    threshold(action, env) {
      const { benefitMs, costKb } = this.economics[action];
      const cost = this.kbPriceMs(env) * costKb;
      return cost / (benefitMs + cost);
    }
    decide(scored, env, active) {
      const choose = (p) => {
        let best = null;
        let bestUtility = 0;
        for (const action of ["preconnect", "prefetch", "prerender"]) {
          const u = this.utility(action, p, env);
          if (u > bestUtility) {
            best = action;
            bestUtility = u;
          }
        }
        return best;
      };
      return decideWithGuards(scored, env, active, choose, this.guards);
    }
  };

  // src/executors/dom.ts
  var DomExecutor = class _DomExecutor {
    doc;
    useRules;
    elements = /* @__PURE__ */ new Set();
    preconnected = /* @__PURE__ */ new Set();
    /** Решения, отправленные через правила: нужны для повтора при блокировке CSP. */
    viaRules = [];
    onViolation = (event) => {
      if (!this.useRules || event.blockedURI !== "inline" || !event.effectiveDirective.startsWith("script-src")) return;
      this.useRules = false;
      const retry = this.viaRules;
      this.viaRules = [];
      for (const d of retry) this.link("prefetch", d.url);
    };
    constructor(options = {}) {
      this.doc = options.document ?? document;
      const mode = options.mode ?? "auto";
      this.useRules = mode === "speculationrules" || mode === "auto" && _DomExecutor.supportsSpeculationRules();
      if (this.useRules) this.doc.addEventListener("securitypolicyviolation", this.onViolation);
    }
    static supportsSpeculationRules() {
      return typeof HTMLScriptElement !== "undefined" && !!HTMLScriptElement.supports?.("speculationrules");
    }
    /** Используемый сейчас механизм (меняется при блокировке CSP). */
    get mechanism() {
      return this.useRules ? "speculationrules" : "link";
    }
    execute(decisions) {
      const rules = {};
      for (const d of decisions) {
        if (d.action === "preconnect") {
          this.preconnect(d.url);
        } else if (this.useRules) {
          (rules[d.action] ??= []).push(d.url);
          this.viaRules.push(d);
        } else {
          this.link("prefetch", d.url);
        }
      }
      const json = {};
      for (const [action, urls] of Object.entries(rules)) {
        json[action] = [{ source: "list", urls, eagerness: "immediate" }];
      }
      if (Object.keys(json).length) {
        const script = this.doc.createElement("script");
        script.type = "speculationrules";
        script.textContent = JSON.stringify(json);
        this.append(script);
      }
    }
    preconnect(url) {
      const origin = new URL(url).origin;
      if (this.preconnected.has(origin)) return;
      this.preconnected.add(origin);
      this.link("preconnect", origin);
    }
    link(rel, href) {
      const link = this.doc.createElement("link");
      link.rel = rel;
      link.href = href;
      this.append(link);
    }
    append(el) {
      this.elements.add(el);
      (this.doc.head ?? this.doc.documentElement).appendChild(el);
    }
    /** Удаление элементов отменяет незавершённые спекуляции и освобождает лимиты браузера. */
    reset() {
      for (const el of this.elements) el.remove();
      this.elements.clear();
      this.preconnected.clear();
      this.viaRules = [];
    }
  };

  // src/recording/trace.ts
  var RECORDED_TELEMETRY = ["pointer", "scroll", "link-hover", "link-press", "link-click"];
  var TraceRecorder = class {
    options;
    maxSteps;
    maxLinks;
    current = null;
    /** Просмотр, завершённый SPA-переходом: его исход приходит после события навигации. */
    previous = null;
    scrollY = 0;
    constructor(options) {
      this.options = options;
      this.maxSteps = options.maxSteps ?? 2e4;
      this.maxLinks = options.maxLinks ?? 2e3;
    }
    /** Подключиться к событиям движка; возвращает функцию отключения. */
    attach(engine) {
      const off = [
        engine.on("telemetry", (event) => this.onTelemetry(event)),
        engine.on("round", (report) => {
          const draft = this.current;
          if (!draft || !report.decisions.length) return;
          for (const d of report.decisions) {
            const link = this.link(draft, d.url);
            if (link >= 0) draft.view.decisions.push([report.ts - draft.view.start, link, d.action, round3(d.probability)]);
          }
        }),
        engine.on("feedback", (feedback) => this.onFeedback(feedback))
      ];
      return () => off.forEach((fn) => fn());
    }
    /** Обёртка над источником кандидатов: запоминает геометрию измеренных ссылок. */
    wrap(source) {
      return {
        start: () => source.start?.(),
        stop: () => source.stop?.(),
        collect: () => {
          const candidates = source.collect();
          const draft = this.current;
          if (draft) {
            const [sx, sy] = this.offset();
            for (const c of candidates) {
              if (!c.rect) continue;
              const link = this.link(draft, c.url, c.sameOrigin);
              if (link < 0 || draft.view.links[link].rect) continue;
              draft.view.links[link].rect = [Math.round(c.rect.x + sx), Math.round(c.rect.y + sy), Math.round(c.rect.width), Math.round(c.rect.height)];
            }
          }
          return candidates;
        }
      };
    }
    offset() {
      return this.options.scroll?.() ?? [0, this.scrollY];
    }
    begin(url, trail, ts) {
      const viewport = this.options.viewport?.() ?? { width: 0, height: 0 };
      this.current = {
        view: {
          v: 1,
          url,
          trail: [...trail],
          start: ts,
          viewport: [viewport.width, viewport.height],
          env: this.options.environment?.(),
          links: [],
          steps: [],
          decisions: [],
          outcome: { t: 0, url: null, link: -1 }
        },
        index: /* @__PURE__ */ new Map()
      };
    }
    /** Номер ссылки в записи (добавляет новую); −1 — превышен лимит ссылок. */
    link(draft, url, sameOrigin2) {
      const known = draft.index.get(url);
      if (known !== void 0) {
        if (sameOrigin2 !== void 0) draft.view.links[known].sameOrigin = sameOrigin2;
        return known;
      }
      if (draft.view.links.length >= this.maxLinks) return -1;
      const index = draft.view.links.push({ url, sameOrigin: sameOrigin2 ?? sameOriginOf(url, draft.view.url), rect: null }) - 1;
      draft.index.set(url, index);
      return index;
    }
    push(draft, step) {
      if (draft.view.steps.length >= this.maxSteps) {
        draft.view.truncated = true;
        return;
      }
      draft.view.steps.push(step);
    }
    onTelemetry(event) {
      if (event.kind === "navigation") {
        const { url, trail } = event.data;
        if (this.current && this.current.view.url !== url) this.previous = this.current;
        this.begin(url, trail, event.ts);
        return;
      }
      if (event.kind === "scroll") this.scrollY = event.data.y;
      const draft = this.current;
      if (!draft) return;
      const t = event.ts - draft.view.start;
      switch (event.kind) {
        case "pointer": {
          const [sx, sy] = this.offset();
          this.push(draft, ["p", t, Math.round(event.data.x + sx), Math.round(event.data.y + sy)]);
          break;
        }
        case "scroll":
          this.push(draft, ["s", t, Math.round(event.data.y)]);
          break;
        case "link-hover": {
          const link = this.link(draft, event.data.url);
          if (link >= 0) this.push(draft, ["h", t, link, event.data.phase === "enter" ? 1 : 0]);
          break;
        }
        case "link-press": {
          const link = this.link(draft, event.data.url);
          if (link >= 0) this.push(draft, ["d", t, link]);
          break;
        }
        case "link-click": {
          const link = this.link(draft, event.data.url);
          if (link >= 0) this.push(draft, ["c", t, link]);
          break;
        }
      }
    }
    onFeedback(feedback) {
      const { outcome } = feedback;
      let draft = null;
      if (this.previous?.view.url === outcome.pageUrl) {
        draft = this.previous;
        this.previous = null;
      } else if (this.current?.view.url === outcome.pageUrl) {
        draft = this.current;
        this.begin(draft.view.url, draft.view.trail, outcome.ts);
      }
      if (!draft) return;
      const view = draft.view;
      view.outcome = { t: Math.max(0, outcome.ts - view.start), url: outcome.url, link: outcome.url === null ? -1 : draft.index.get(outcome.url) ?? -1 };
      if (!view.steps.length && outcome.url === null) return;
      this.options.onRecord(view);
    }
  };
  function sameOriginOf(url, pageUrl) {
    try {
      return new URL(url).origin === new URL(pageUrl).origin;
    } catch {
      return false;
    }
  }
  var round3 = (x) => Math.round(x * 1e3) / 1e3;

  // src/sensors/navigation.ts
  var NavigationSensor = class {
    id = "navigation";
    produces = ["navigation"];
    options;
    emit;
    trail = [];
    current = "";
    cleanup = [];
    constructor(options = {}) {
      this.options = options;
    }
    start(emit) {
      this.emit = emit;
      this.current = normalizeUrl(location.href);
      this.trail = this.options.trail?.slice() ?? this.restore();
      if (this.trail[this.trail.length - 1] === this.current) this.trail.pop();
      this.persist();
      emit("navigation", { url: this.current, type: "load", trail: this.trail.slice() });
      const nav = globalThis.navigation;
      if (nav) {
        const onChange = (event) => {
          const t = event.navigationType;
          this.changed(t === "replace" ? "replace" : t === "traverse" ? "traverse" : "push");
        };
        nav.addEventListener("currententrychange", onChange);
        this.cleanup.push(() => nav.removeEventListener("currententrychange", onChange));
        return;
      }
      for (const method of ["pushState", "replaceState"]) {
        const original = history[method];
        history[method] = (...args) => {
          original.apply(history, args);
          this.changed(method === "pushState" ? "push" : "replace");
        };
        this.cleanup.push(() => history[method] = original);
      }
      const onPop = () => this.changed("traverse");
      addEventListener("popstate", onPop);
      this.cleanup.push(() => removeEventListener("popstate", onPop));
    }
    changed(type) {
      const url = normalizeUrl(location.href);
      if (url === this.current) return;
      if (type !== "replace") {
        this.trail.push(this.current);
        const max = this.options.maxTrail ?? 8;
        if (this.trail.length > max) this.trail.splice(0, this.trail.length - max);
      }
      this.current = url;
      this.persist();
      this.emit?.("navigation", { url, type, trail: this.trail.slice() });
    }
    get key() {
      return this.options.storageKey ?? "webprefetch.trail";
    }
    restore() {
      if (this.options.persist === false) return [];
      try {
        const raw = sessionStorage.getItem(this.key);
        const parsed = raw ? JSON.parse(raw) : [];
        return Array.isArray(parsed) ? parsed.filter((x) => typeof x === "string") : [];
      } catch {
        return [];
      }
    }
    /** В хранилище кладётся история вместе с текущей страницей — для следующего документа. */
    persist() {
      if (this.options.persist === false) return;
      try {
        sessionStorage.setItem(this.key, JSON.stringify([...this.trail, this.current]));
      } catch {
      }
    }
    stop() {
      for (const fn of this.cleanup) fn();
      this.cleanup = [];
      this.emit = void 0;
    }
  };

  // src/sensors/pointer.ts
  var PointerSensor = class {
    id = "pointer";
    produces = ["pointer"];
    sampleMs;
    stopFn;
    constructor(options = {}) {
      this.sampleMs = options.sampleMs ?? 40;
    }
    start(emit) {
      let last = 0;
      const onMove = (event) => {
        if (event.pointerType === "touch") return;
        const now = Date.now();
        if (now - last < this.sampleMs) return;
        last = now;
        emit("pointer", { x: event.clientX, y: event.clientY }, now);
      };
      document.addEventListener("pointermove", onMove, { passive: true });
      this.stopFn = () => document.removeEventListener("pointermove", onMove);
    }
    stop() {
      this.stopFn?.();
      this.stopFn = void 0;
    }
  };
  var ScrollSensor = class {
    id = "scroll";
    produces = ["scroll"];
    sampleMs;
    stopFn;
    constructor(options = {}) {
      this.sampleMs = options.sampleMs ?? 100;
    }
    start(emit) {
      let lastTs = Date.now();
      let lastY = scrollY;
      const onScroll = () => {
        const now = Date.now();
        const dt = now - lastTs;
        if (dt < this.sampleMs) return;
        emit("scroll", { y: scrollY, velocity: (scrollY - lastY) / dt * 1e3 }, now);
        lastTs = now;
        lastY = scrollY;
      };
      addEventListener("scroll", onScroll, { passive: true });
      this.stopFn = () => removeEventListener("scroll", onScroll);
    }
    stop() {
      this.stopFn?.();
      this.stopFn = void 0;
    }
  };
  var LifecycleSensor = class {
    id = "lifecycle";
    produces = ["lifecycle"];
    stopFn;
    start(emit) {
      const onVisibility = () => emit("lifecycle", { phase: document.visibilityState === "visible" ? "visible" : "hidden" });
      const onHide = () => emit("lifecycle", { phase: "pagehide" });
      document.addEventListener("visibilitychange", onVisibility);
      addEventListener("pagehide", onHide);
      this.stopFn = () => {
        document.removeEventListener("visibilitychange", onVisibility);
        removeEventListener("pagehide", onHide);
      };
    }
    stop() {
      this.stopFn?.();
      this.stopFn = void 0;
    }
  };

  // src/sensors/links.ts
  function navigable(anchor) {
    if (anchor.protocol !== "http:" && anchor.protocol !== "https:") return false;
    if (anchor.hasAttribute("download") || anchor.hasAttribute("data-no-prefetch")) return false;
    return !anchor.target || anchor.target === "_self";
  }
  function anchorOf(target) {
    const anchor = target instanceof Element ? target.closest("a[href]") : null;
    return anchor && navigable(anchor) ? anchor : null;
  }
  var LinkInteractionSensor = class {
    id = "link-interaction";
    produces = ["link-hover", "link-press", "link-click"];
    stopFn;
    start(emit) {
      let hovered = null;
      const setHovered = (anchor) => {
        if (anchor === hovered) return;
        if (hovered) emit("link-hover", { url: normalizeUrl(hovered.href), phase: "leave" });
        hovered = anchor;
        if (anchor) emit("link-hover", { url: normalizeUrl(anchor.href), phase: "enter" });
      };
      const onOver = (event) => {
        if (event.pointerType !== "touch") setHovered(anchorOf(event.target));
      };
      const onLeave = (event) => {
        if (event.target === document.documentElement) setHovered(null);
      };
      const onFocusIn = (event) => setHovered(anchorOf(event.target));
      const onFocusOut = () => setHovered(null);
      const onDown = (event) => {
        const anchor = event.button === 0 ? anchorOf(event.target) : null;
        if (anchor) emit("link-press", { url: normalizeUrl(anchor.href) });
      };
      const onClick = (event) => {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const anchor = anchorOf(event.target);
        if (anchor) emit("link-click", { url: normalizeUrl(anchor.href) });
      };
      const opts = { passive: true, capture: true };
      document.addEventListener("pointerover", onOver, opts);
      document.documentElement.addEventListener("pointerleave", onLeave, opts);
      document.addEventListener("focusin", onFocusIn, opts);
      document.addEventListener("focusout", onFocusOut, opts);
      document.addEventListener("pointerdown", onDown, opts);
      document.addEventListener("click", onClick, opts);
      this.stopFn = () => {
        document.removeEventListener("pointerover", onOver, opts);
        document.documentElement.removeEventListener("pointerleave", onLeave, opts);
        document.removeEventListener("focusin", onFocusIn, opts);
        document.removeEventListener("focusout", onFocusOut, opts);
        document.removeEventListener("pointerdown", onDown, opts);
        document.removeEventListener("click", onClick, opts);
      };
    }
    stop() {
      this.stopFn?.();
      this.stopFn = void 0;
    }
  };
  var DomLinkSource = class {
    max;
    ttlMs;
    visible = /* @__PURE__ */ new Set();
    intersection;
    mutation;
    cache = [];
    cacheTs = -Infinity;
    rescanPending = false;
    invalidate = () => {
      this.cacheTs = -Infinity;
    };
    constructor(options = {}) {
      this.max = options.max ?? 150;
      this.ttlMs = options.ttlMs ?? 400;
    }
    start() {
      this.intersection = new IntersectionObserver((entries) => {
        for (const entry of entries) {
          const anchor = entry.target;
          if (entry.isIntersecting) this.visible.add(anchor);
          else this.visible.delete(anchor);
        }
        this.invalidate();
      });
      this.scan();
      this.mutation = new MutationObserver(() => {
        if (this.rescanPending) return;
        this.rescanPending = true;
        setTimeout(() => {
          this.rescanPending = false;
          this.scan();
        }, 300);
      });
      this.mutation.observe(document.documentElement, { childList: true, subtree: true });
      addEventListener("scroll", this.invalidate, { passive: true, capture: true });
      addEventListener("resize", this.invalidate, { passive: true });
    }
    scan() {
      if (!this.intersection) return;
      for (const anchor of this.visible) if (!anchor.isConnected) this.visible.delete(anchor);
      for (const anchor of document.querySelectorAll("a[href]")) this.intersection.observe(anchor);
      this.invalidate();
    }
    collect() {
      const now = Date.now();
      if (now - this.cacheTs < this.ttlMs) return this.cache;
      const out = [];
      const vw = innerWidth;
      const vh = innerHeight;
      for (const anchor of this.visible) {
        if (out.length >= this.max) break;
        if (!anchor.isConnected || !navigable(anchor)) continue;
        const r = anchor.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        out.push({
          url: normalizeUrl(anchor.href),
          rect: { x: r.left, y: r.top, width: r.width, height: r.height },
          inViewport: cx >= 0 && cx <= vw && cy >= 0 && cy <= vh,
          sameOrigin: anchor.origin === location.origin
        });
      }
      this.cache = out;
      this.cacheTs = now;
      return out;
    }
    stop() {
      this.intersection?.disconnect();
      this.mutation?.disconnect();
      this.intersection = this.mutation = void 0;
      this.visible.clear();
      removeEventListener("scroll", this.invalidate, { capture: true });
      removeEventListener("resize", this.invalidate);
      this.invalidate();
    }
  };

  // src/browser.ts
  function browserEnvironment() {
    const conn = navigator.connection;
    return {
      saveData: conn?.saveData ?? false,
      effectiveType: conn?.effectiveType,
      downlinkMbps: conn?.downlink,
      visible: document.visibilityState === "visible"
    };
  }
  function defaultSensors(navigation = {}) {
    return [
      new NavigationSensor(navigation),
      new LifecycleSensor(),
      new LinkInteractionSensor(),
      new PointerSensor(),
      new ScrollSensor()
    ];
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
  var KEYS = {
    settings: "webprefetch.settings",
    models: "webprefetch.models",
    stats: "webprefetch.stats",
    dataset: "webprefetch.dataset",
    trails: "webprefetch.trails",
    traces: "webprefetch.traces",
    salt: "webprefetch.salt"
  };
  function buildRegistry(settings, store) {
    const registry = new ModelRegistry({
      predictors: MODEL_KEYS.map((key) => MODEL_CATALOG[key].create()),
      combiner: COMBINERS[settings.combiner].create(),
      store,
      storageKey: KEYS.models
    });
    for (const key of MODEL_KEYS) registry.setEnabled(key, settings.models[key]);
    return registry;
  }

  // extension/src/content.ts
  function send(message) {
    chrome.runtime.sendMessage(message).catch(() => {
    });
  }
  function reportPageLoad() {
    const nav = performance.getEntriesByType("navigation")[0];
    if (!nav) return;
    const activation = nav.activationStart ?? 0;
    const report = {
      url: normalizeUrl(location.href),
      prefetched: nav.deliveryType === "navigational-prefetch",
      prerendered: activation > 0,
      // Для заранее отрисованной страницы отсчёт идёт от момента активации.
      ttfbMs: Math.max(0, nav.responseStart - activation)
    };
    send({ type: "page-load", report });
  }
  async function main() {
    const hello = await chrome.runtime.sendMessage({ type: "hello" });
    reportPageLoad();
    if (!hello?.settings.enabled) return;
    const { settings } = hello;
    const registry = buildRegistry(settings);
    registry.importState(hello.snapshot);
    const recorder = settings.collectTraces ? new TraceRecorder({
      onRecord: (view) => send({ type: "trace", view }),
      scroll: () => [scrollX, scrollY],
      viewport: () => ({ width: innerWidth, height: innerHeight }),
      environment: browserEnvironment
    }) : null;
    const links = new DomLinkSource();
    const engine = new PrefetchEngine({
      registry,
      policy: new UtilityPolicy({
        thrift: settings.thrift,
        actions: settings.allowPrerender ? ["preconnect", "prefetch", "prerender"] : ["preconnect", "prefetch"]
      }),
      executor: new DomExecutor({ mode: settings.mechanism }),
      sensors: defaultSensors({ trail: hello.trail, persist: false }),
      candidates: recorder ? recorder.wrap(links) : links,
      telemetry: recorder ? RECORDED_TELEMETRY : [],
      environment: browserEnvironment,
      viewport: () => ({ width: innerWidth, height: innerHeight }),
      dryRun: settings.dryRun
    });
    engine.on("feedback", (feedback) => send({ type: "feedback", feedback, metrics: engine.metrics.drain() }));
    recorder?.attach(engine);
    await engine.start();
  }
  var doc = document;
  if (doc.prerendering) document.addEventListener("prerenderingchange", () => void main(), { once: true });
  else void main();
})();
