const { pricingFor, costInr, deepseekPeak } = require('../src/agent/provider');

describe('AI pricing', () => {
  const cfg = { provider: 'deepseek', model: 'deepseek-flash', pricing_per_1m: { currency: 'USD', input: 0.27, cached_input: 0.07, output: 1.1 } };
  const peak = new Date('2026-12-07T07:00:00Z');      // Monday 07:00 UTC
  const offPeak = new Date('2026-12-07T12:00:00Z');   // Monday 12:00 UTC
  const weekend = new Date('2026-12-05T07:00:00Z');   // Saturday

  test('peak hours are 01-04 and 06-10 UTC on weekdays', () => {
    expect(deepseekPeak(peak)).toBe(true);
    expect(deepseekPeak(new Date('2026-12-07T04:00:00Z'))).toBe(false);
    expect(deepseekPeak(offPeak)).toBe(false);
    expect(deepseekPeak(weekend)).toBe(false);
  });

  test("DeepSeek models use DeepSeek's price list, half price off-peak; the saved prices are ignored", () => {
    expect(pricingFor(cfg, 'deepseek-flash', peak)).toEqual({ currency: 'USD', input: 0.3, cached_input: 0.006, output: 1.2 });
    expect(pricingFor(cfg, 'DeepSeek-V4.1-Flash-1017', offPeak)).toEqual({ currency: 'USD', input: 0.15, cached_input: 0.003, output: 0.6 });
    expect(pricingFor(cfg, 'deepseek-v4-pro', peak)).toMatchObject({ input: 1.32, cached_input: 0.044, output: 3.96 });
  });

  test('other models use the prices saved on the AI Agent page', () => {
    expect(pricingFor({ ...cfg, provider: 'openai' }, 'gpt-x', peak)).toBe(cfg.pricing_per_1m);
    expect(pricingFor(cfg, 'mock-model', peak)).toBe(cfg.pricing_per_1m);
  });

  test('cost in rupees: fresh input, cached input and output at their own prices', () => {
    const usage = { input: 1_000_000, cached: 900_000, output: 100_000 };
    // 100k fresh * 0.3 + 900k cached * 0.006 + 100k out * 1.2 = 0.03 + 0.0054 + 0.12 = $0.1554
    expect(costInr(usage, pricingFor(cfg, 'deepseek-flash', peak), 90)).toBeCloseTo(0.1554 * 90, 6);
    expect(costInr(usage, pricingFor(cfg, 'deepseek-flash', offPeak), 90)).toBeCloseTo(0.0777 * 90, 6);
  });
});
