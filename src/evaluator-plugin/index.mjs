import { benchmark } from './benchmark.mjs';
import { solver } from './solver.mjs';
import { modelCall } from './accounting.mjs';
export const inject = ['evaluator'];
export function apply(ctx) {
  ctx.evaluator.register(
    'benchmark',
    'pr-review-replay',
    (value) => value,
    (config) => benchmark(config, modelCall(config.chargeTracked)),
  );
  ctx.evaluator.register(
    'solver',
    'pr-review-skill',
    (value) => value,
    (config) => solver(config, modelCall(config.chargeTracked)),
  );
}
