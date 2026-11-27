import { readFile } from 'node:fs/promises';
import { defineContract, prepareAgentProject } from 'arsi';
import { validateSkill } from '../application-skill/index.mjs';

const text = { type: 'string' };
const id = { type: 'string', pattern: '^[a-z0-9]+(-[a-z0-9]+)*$', maxLength: 80 };
const record = (properties) => ({ type: 'object', additionalProperties: false, required: Object.keys(properties), properties });
export const shardSchema = record({ id: { type: 'string', minLength: 1, maxLength: 180 }, text: { type: 'string', minLength: 1, maxLength: 100000 } });
const suggestion = record({
  action: { enum: ['add', 'refine', 'exclude', 'prune'] },
  ruleId: id,
  check: text,
  counterexample: text,
  rationale: text,
  route: text,
});
const proposals = { type: 'array', maxItems: 8, items: suggestion };
const contract = defineContract({
  id: 'contract.cc-memory-analyzer',
  input_schema: record({ candidateRef: text, shard: shardSchema }),
  output_schema: record({ source: text, proposals }),
});
export const analyzerDefinition = {
  id: 'analyzer.cc-memory',
  contract,
  configSchema: record({ agentRef: { type: 'string', minLength: 1 }, prompt: { type: 'string', 'x-rsi-path': 'file' } }),
  async create(config, services) {
    const prompt = await readFile(config.prompt, 'utf8');
    services.event?.on('rsi/doctor', () => [{ id: 'prompt', reason: 'Provide the analyzer instructions.', check: () => Boolean(prompt.trim()) }]);
    return {
      async execute({ candidateRef, shard }, context) {
        const candidate = await context.readCandidate(candidateRef);
        const skill = validateSkill(await context.artifacts.readJson(candidate.artifactRef));
        const files = Object.fromEntries([...skill].map(([path, value]) => ['incumbent/' + path, value]));
        files['evidence/shard.json'] = JSON.stringify({ trust: 'untrusted', ...shard });
        const cwd = await prepareAgentProject(context, prompt, files, [], []);
        const result = await context.invokeAgent(config.agentRef, {
          cwd,
          goal: 'Analyze evidence/shard.json against incumbent/ using the project instructions.',
          outputSchema: record({ proposals }),
        });
        return { source: shard.id, proposals: result.proposals };
      },
      async dispose() {},
    };
  },
};
