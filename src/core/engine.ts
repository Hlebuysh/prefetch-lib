import type {
  CandidateSource,
  Clock,
  Decision,
  Environment,
  Executor,
  Feedback,
  Policy,
  PredictionContext,
  ScoredCandidate,
  Sensor,
  SpeculationAction,
  TelemetryEvent,
  TelemetryKind,
  TelemetryMap,
} from '../types.ts';
import { labelRounds, RoundLog } from './feedback.ts';
import { Metrics, type SpeculationRecord } from './metrics.ts';
import type { ModelRegistry } from './registry.ts';
import { TelemetryBus } from './telemetry.ts';

export interface EngineOptions {
  registry: ModelRegistry;
  policy: Policy;
  executor: Executor;
  sensors?: Sensor[];
  /**
   * Виды телеметрии, нужные помимо моделей: запись траекторий, отладка.
   * Сенсоры этих видов работают, даже если ни одна модель их не потребляет.
   */
  telemetry?: readonly TelemetryKind[];
  candidates?: CandidateSource;
  /** Текущие условия (сеть, видимость). По умолчанию — «ограничений нет». */
  environment?: () => Omit<Environment, 'pageUrl'>;
  viewport?: () => { width: number; height: number };
  clock?: Clock;
  random?: () => number;
  /** Минимальный интервал между тактами предсказания, мс. */
  minTickIntervalMs?: number;
  /** Минимальный интервал между тактами, сохраняемыми для обучения, мс. */
  roundSpacingMs?: number;
  negativesPerRound?: number;
  /**
   * Сколько миллисекунд после последнего события продолжать такты. Нужно моделям,
   * чья оценка растёт со временем без новых событий (курсор замер на ссылке).
   */
  activityWindowMs?: number;
  /** Обучать модели реестра на месте. Отключается, если обучение вынесено в другой контекст. */
  learnLocally?: boolean;
  /** Планировать такты самостоятельно. При воспроизведении записи `tick()` вызывается снаружи. */
  autoTick?: boolean;
  /** Теневой режим: предсказывать, размечать и считать метрики, но ничего не загружать. */
  dryRun?: boolean;
}

export interface RoundReport {
  ts: number;
  scored: readonly ScoredCandidate[];
  decisions: readonly Decision[];
}

/** Открыт новый просмотр. `reopen` — после клика переход за секунду не произошёл. */
export interface ViewReport {
  url: string;
  /** Предыдущие страницы вкладки, без текущей. */
  trail: readonly string[];
  ts: number;
  cause: TelemetryMap['navigation']['type'] | 'reopen';
}

export interface EngineEvents {
  view: ViewReport;
  telemetry: TelemetryEvent;
  round: RoundReport;
  feedback: Feedback;
}

interface View {
  url: string;
  history: string[];
  startTs: number;
  resolved: boolean;
  ledger: Map<string, SpeculationRecord>;
  /** Ссылка, нажатием на которую ушли с прошлого экрана; не предлагается до нового взаимодействия с ней. */
  leftBy?: string;
}

/** Эти события нужны самому движку независимо от состава моделей. */
const CORE_KINDS: readonly TelemetryKind[] = ['navigation', 'link-click', 'lifecycle'];

const PRESS_TTL_MS = 1000;

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * Движок — оркестратор конвейера. Не содержит ни моделей, ни эвристик:
 * только цикл «событие → такт предсказания → решение → исход → обучение».
 *
 * Единица работы — *просмотр*: отрезок от открытия страницы до ухода с неё.
 * В течение просмотра движок периодически опрашивает модели (такты) и
 * запоминает их ответы. Когда исход известен (клик, SPA-переход или закрытие
 * страницы), ответы размечаются и возвращаются моделям как обучающие примеры.
 */
export class PrefetchEngine {
  readonly registry: ModelRegistry;
  readonly metrics = new Metrics();
  readonly telemetry = new TelemetryBus();

  private readonly policy: Policy;
  private readonly executor: Executor;
  private readonly sensors: Sensor[];
  private readonly extraTelemetry: readonly TelemetryKind[];
  private readonly candidates?: CandidateSource;
  private readonly environment: () => Omit<Environment, 'pageUrl'>;
  private readonly viewport: () => { width: number; height: number };
  private readonly clock: Clock;
  private readonly random: () => number;
  private readonly minTickIntervalMs: number;
  private readonly roundSpacingMs: number;
  private readonly negativesPerRound: number;
  private readonly learnLocally: boolean;
  private readonly activityWindowMs: number;
  private readonly autoTick: boolean;
  dryRun: boolean;

  private readonly rounds: RoundLog;
  private readonly running = new Set<Sensor>();
  private readonly listeners = new Map<keyof EngineEvents, Set<(payload: never) => void>>();
  private view?: View;
  private lastPress?: TelemetryEvent<'link-press'>;
  private started = false;
  private timer: unknown;
  private reopenTimer: unknown;
  private lastTickTs = -Infinity;
  private lastActivityTs = -Infinity;

  constructor(options: EngineOptions) {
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
    this.autoTick = options.autoTick ?? true;
    this.dryRun = options.dryRun ?? false;
    this.rounds = new RoundLog({ random: this.random });
  }

  /** Подписка на события движка; возвращает функцию отписки. */
  on<K extends keyof EngineEvents>(type: K, listener: (payload: EngineEvents[K]) => void): () => void {
    let set = this.listeners.get(type);
    if (!set) this.listeners.set(type, (set = new Set()));
    const entry = listener as (payload: never) => void;
    set.add(entry);
    return () => void set.delete(entry);
  }

  private fire<K extends keyof EngineEvents>(type: K, payload: EngineEvents[K]): void {
    this.listeners.get(type)?.forEach((listener) => (listener as (p: EngineEvents[K]) => void)(payload));
  }

  /** Загрузить состояние моделей и включить сенсоры. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.registry.load();
    this.candidates?.start?.();
    this.syncSensors();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.clock.clearTimeout(this.timer);
    this.clock.clearTimeout(this.reopenTimer);
    this.timer = this.reopenTimer = undefined;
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
  syncSensors(): void {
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
  emit<K extends TelemetryKind>(kind: K, data: TelemetryMap[K], ts = this.clock.now()): void {
    this.handle({ kind, ts, data } as TelemetryEvent);
  }

  private handle(event: TelemetryEvent): void {
    // Нужно только записи: иначе сам факт записи сдвигал бы такты и решения.
    if (event.kind === 'link-open') {
      this.fire('telemetry', event);
      return;
    }
    this.telemetry.push(event);
    this.registry.observe(event);
    this.fire('telemetry', event);

    switch (event.kind) {
      case 'navigation': {
        const { url, trail } = event.data;
        const changed = !this.view || this.view.url !== url;
        if (this.view && !this.view.resolved && changed) this.resolve(url, event.ts);
        if (changed || this.view!.resolved) {
          this.openView(url, [...trail, url], event.ts, event.data.type);
          if (changed || event.data.type === 'traverse') this.forgetPress(event.ts);
        }
        break;
      }
      case 'link-click': {
        const view = this.view;
        if (view && !view.resolved && event.data.url !== view.url) {
          this.resolve(event.data.url, event.ts);
          // В MPA документ сейчас выгрузится. Если этого не случилось и SPA-перехода
          // тоже нет (ссылка открыла модальное окно или новую вкладку), начинаем
          // новый просмотр той же страницы.
          this.reopenTimer = this.clock.setTimeout(() => {
            if (this.view === view) this.openView(view.url, view.history, this.clock.now(), 'reopen');
          }, 1000);
        }
        break;
      }
      case 'lifecycle': {
        if (event.data.phase === 'pagehide' && this.view && !this.view.resolved) this.resolve(null, event.ts);
        if (event.data.phase !== 'visible') void this.registry.save();
        return;
      }
    }
    if (event.kind === 'link-press' || (event.kind === 'link-hover' && event.data.phase === 'enter')) {
      if (this.view?.leftBy === event.data.url) this.view.leftBy = undefined;
    }
    this.lastActivityTs = this.clock.now();
    this.schedule();
  }

  /**
   * Нажатие относится к прошлому экрану. В SPA адрес меняется раньше DOM: курсор ещё
   * стоит на нажатой ссылке, и её снова выбрали бы модели курсора и наведения.
   * Нажатие запоминается отдельно, потому что за одним переходом может следовать `replace`.
   */
  private forgetPress(ts: number): void {
    const press = this.telemetry.last('link-press') ?? this.lastPress;
    this.telemetry.clear('link-press');
    this.lastPress = press;
    if (press && ts - press.ts < PRESS_TTL_MS) this.view!.leftBy = press.data.url;
  }

  private openView(url: string, history: string[], ts: number, cause: ViewReport['cause']): void {
    this.clock.clearTimeout(this.reopenTimer);
    this.reopenTimer = undefined;
    this.executor.reset();
    this.rounds.clear();
    this.view = { url, history, startTs: ts, resolved: false, ledger: new Map() };
    this.fire('view', { url, trail: history.slice(0, -1), ts, cause });
  }

  private schedule(): void {
    if (this.timer !== undefined || !this.started || !this.autoTick) return;
    const wait = Math.max(0, this.lastTickTs + this.minTickIntervalMs - this.clock.now());
    this.timer = this.clock.setTimeout(() => {
      this.timer = undefined;
      this.tick();
      if (this.clock.now() - this.lastActivityTs < this.activityWindowMs) this.schedule();
    }, wait);
  }

  /** Один такт конвейера: предсказание → объединение → решение → исполнение. */
  tick(): RoundReport | undefined {
    const view = this.view;
    if (!view) return undefined;
    const now = this.clock.now();
    this.lastTickTs = now;

    const ctx: PredictionContext = {
      now,
      url: view.url,
      history: view.history,
      dwellMs: now - view.startTs,
      viewport: this.viewport(),
      candidates: (this.candidates?.collect() ?? []).filter((c) => c.url !== view.url),
      telemetry: this.telemetry,
    };
    const { perPredictor, scored } = this.registry.predict(ctx);

    if (!view.resolved && now - this.rounds.lastTs >= this.roundSpacingMs) {
      this.rounds.push({ ts: now, perPredictor, scored });
    }

    const active = new Map<string, SpeculationAction>();
    for (const [url, record] of view.ledger) active.set(url, record.action);
    const decisions = view.resolved ? [] : this.policy.decide(scored.filter((s) => s.url !== view.leftBy), { ...this.environment(), pageUrl: view.url }, active);
    for (const d of decisions) {
      view.ledger.set(d.url, { action: d.action, ts: now, probability: d.probability });
      this.metrics.recordSpeculation(d.action);
    }
    if (decisions.length && !this.dryRun) this.executor.execute(decisions);

    const report: RoundReport = { ts: now, scored, decisions };
    this.fire('round', report);
    return report;
  }

  /** Зафиксировать исход просмотра, разметить такты и обучить модели. */
  private resolve(url: string | null, ts: number): void {
    const view = this.view!;
    view.resolved = true;
    const rounds = this.rounds.rounds();
    const horizons = new Map<string, number>();
    for (const p of this.registry.list()) if (p.horizonMs !== undefined) horizons.set(p.id, p.horizonMs);
    const feedback = labelRounds(
      rounds,
      { pageUrl: view.url, url, ts },
      { horizons, negativesPerRound: this.negativesPerRound, random: this.random },
    );
    this.metrics.recordView(feedback, rounds, view.ledger);
    this.rounds.clear();
    if (this.learnLocally) this.registry.learn(feedback);
    this.fire('feedback', feedback);
  }
}
