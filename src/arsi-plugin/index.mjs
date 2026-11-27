import { fileURLToPath } from 'node:url';
import { applicationDefinition } from './application-skill/index.mjs';
import { analyzerDefinition } from './analyzer-cc-memory/index.mjs';
import { evaluatorDefinition } from './evaluator-pr-review/index.mjs';
import { selectorDefinition } from './selector-non-regression/index.mjs';

export function register(registry) {
  for (const definition of [applicationDefinition, analyzerDefinition, evaluatorDefinition, selectorDefinition])
    registry.registerOperation(definition);
  registry.registerPolicy('policy.cc-memory', fileURLToPath(new URL('./policies/cc-memory/policy.yaml', import.meta.url)));
}
