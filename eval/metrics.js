// Накопитель метрик офлайн-оценки.
//
// Разделены три группы показателей: качество прогноза (precision/recall),
// цена прогноза (избыточные запросы и трафик) и интегральный эффект
// (сэкономленная задержка за вычетом штрафа за промахи). Только третья
// группа позволяет сравнивать модели, работающие с разным числом кандидатов:
// модель, грузящая всё подряд, выигрывает по recall и проигрывает по нему.

export class MetricsAccumulator {
  /**
   * @param {(url: string) => number} sizeOf  фактический объём ресурса, байт
   * @param {{gain: Function, cost: Function}} costModel  оценка G и C
   * @param {object} net  сетевой контекст прогона
   */
  constructor(sizeOf, costModel, net) {
    this.sizeOf = sizeOf;
    this.costModel = costModel;
    this.net = net;
    this.steps = 0;
    this.stepsCovered = 0;
    this.issued = 0;
    this.hits = 0;
    this.bytesUseful = 0;
    this.bytesWasted = 0;
    this.latencySavedMs = 0;
    this.wastedCostMs = 0;
    this.rankHits = new Map(); // k -> число попаданий в топ-k полного ранга
    this.predictTimeMs = 0;
  }

  /**
   * @param {{url: string}[]} issued   кандидаты, отправленные на предзагрузку
   * @param {{url: string}[]} ranked   полное ранжирование модели (для @k)
   * @param {string} actual            фактически посещённый ресурс
   */
  observe(issued, ranked, actual) {
    this.steps += 1;
    if (issued.length) this.stepsCovered += 1;
    this.issued += issued.length;

    for (const c of issued) {
      const bytes = this.sizeOf(c.url);
      if (c.url === actual) {
        this.hits += 1;
        this.bytesUseful += bytes;
        this.latencySavedMs += this.costModel.gain(bytes, this.net);
      } else {
        this.bytesWasted += bytes;
        this.wastedCostMs += this.costModel.cost(bytes, this.net);
      }
    }

    for (const k of [1, 3, 5]) {
      const inTop = ranked.slice(0, k).some((c) => c.url === actual);
      if (inTop) this.rankHits.set(k, (this.rankHits.get(k) || 0) + 1);
    }
  }

  summary() {
    const div = (a, b) => (b ? a / b : 0);
    return {
      steps: this.steps,
      issued: this.issued,
      hits: this.hits,
      // Доля предзагрузок, оказавшихся востребованными.
      precision: div(this.hits, this.issued),
      // Доля навигаций, покрытых верной предзагрузкой (hit ratio).
      hitRatio: div(this.hits, this.steps),
      // Доля напрасных предзагрузок.
      wasteRatio: div(this.issued - this.hits, this.issued),
      // Доля навигаций, для которых модель вообще выдала кандидатов.
      coverage: div(this.stepsCovered, this.steps),
      candidatesPerStep: div(this.issued, this.steps),
      // Качество ранжирования независимо от правила отбора.
      recallAt1: div(this.rankHits.get(1) || 0, this.steps),
      recallAt3: div(this.rankHits.get(3) || 0, this.steps),
      recallAt5: div(this.rankHits.get(5) || 0, this.steps),
      // Цена прогноза.
      mbWasted: this.bytesWasted / (1024 * 1024),
      mbPerStep: div(this.bytesUseful + this.bytesWasted, this.steps) / (1024 * 1024),
      byteWasteRatio: div(this.bytesWasted, this.bytesUseful + this.bytesWasted),
      // Интегральный эффект «выигрыш — затраты».
      latencySavedMsPerStep: div(this.latencySavedMs, this.steps),
      netUtilityMsPerStep: div(this.latencySavedMs - this.wastedCostMs, this.steps),
      predictTimeUsPerStep: div(this.predictTimeMs * 1000, this.steps),
    };
  }
}
