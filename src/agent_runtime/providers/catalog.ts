import { cachedJsonFile } from '../../persistence/atomicJson';
import { parseThinkingLevel, type LimitPeriod, type ThinkingLevel } from '../types';

export interface ModelProfile {
  strengths: string;
  benchmarks: readonly string[];
  reviews: string;
  sources?: readonly string[];
  cost: { input: number; output: number; note?: string };
}

export interface ModelInfo {
  id: string;
  vendor: Vendor;
  profile: ModelProfile;
}

export interface VendorInfo {
  id: Vendor;
  displayName: string;
  command: string;
  accountName: string;
  apiKeyEnv: string;
  credentialEnv: string;
  scrubEnv: readonly string[];
  profileDirEnv: string;
  // Codex ignores OPENAI_API_KEY when a ChatGPT login exists in its home, so API keys need an isolated profile login.
  apiKeyLogin: boolean;
  limitPeriod: LimitPeriod;
}

const VENDOR_TABLE = {
  claude: {
    id: 'claude',
    displayName: 'Claude',
    command: 'claude',
    accountName: 'Claude',
    apiKeyEnv: 'ANTHROPIC_API',
    credentialEnv: 'ANTHROPIC_API_KEY',
    scrubEnv: [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'CLAUDE_CODE_OAUTH_TOKEN',
      'CLAUDE_CODE_USE_BEDROCK',
      'CLAUDE_CODE_USE_VERTEX',
      'CLAUDE_CODE_USE_FOUNDRY',
    ],
    profileDirEnv: 'CLAUDE_CONFIG_DIR',
    apiKeyLogin: false,
    limitPeriod: '5-hour',
  },
  gpt: {
    id: 'gpt',
    displayName: 'Codex',
    command: 'codex',
    accountName: 'ChatGPT',
    apiKeyEnv: 'OPENAI_SECRET',
    credentialEnv: 'OPENAI_API_KEY',
    scrubEnv: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
    profileDirEnv: 'CODEX_HOME',
    apiKeyLogin: true,
    limitPeriod: '7-day',
  },
} as const;

export type Vendor = keyof typeof VENDOR_TABLE;

export const VENDOR_INFO: Record<Vendor, VendorInfo> = VENDOR_TABLE;

export const VENDORS: readonly Vendor[] = Object.keys(VENDOR_TABLE) as Vendor[];

export function vendorNamed(name: string | undefined): Vendor | undefined {
  const typed = name?.toLocaleLowerCase();
  return VENDORS.find(vendor => vendor === typed || VENDOR_TABLE[vendor].command === typed);
}

export function parseVendor(name: string | undefined): Vendor {
  const vendor = vendorNamed(name);
  if (vendor) return vendor;
  throw new Error(`Unknown provider "${name ?? ''}". Try: ${VENDORS.map(id => VENDOR_TABLE[id].command).join(', ')}`);
}

export const MODELS: readonly ModelInfo[] = [
  {
    id: 'gpt-5.5',
    vendor: 'gpt',
    profile: {
      strengths: 'Legacy model for sustained coding, debugging and research across tools. Newer GPT-5.6 and GPT-6 tiers offer alternatives at lower prices.',
      benchmarks: [
        'Terminal-Bench 2.0 82.7% (OpenAI, April 2026)',
        'OSWorld-Verified 78.7% (OpenAI, April 2026)',
      ],
      reviews: 'Cursor’s launch testing reported greater persistence and more reliable tool use than GPT-5.4. OpenAI reports fewer tokens used on Codex tasks than its predecessor.',
      cost: { input: 5, output: 30, note: 'Above 272K input tokens, input costs double and output costs rise by 50%.' },
      sources: [
        'https://openai.com/index/introducing-gpt-5-5/',
        'https://developers.openai.com/api/docs/models/gpt-5.5',
      ],
    },
  },
  {
    id: 'gpt-5.6-luna',
    vendor: 'gpt',
    profile: {
      strengths: 'Fast, inexpensive work such as extraction, short summaries and small edits with clear instructions. Long-context recall is substantially below Terra and Sol.',
      benchmarks: [
        'Terminal-Bench 2.1 84.7% (OpenAI, July 2026)',
        'MRCR v2 256K–512K 41.3% (OpenAI, July 2026)',
      ],
      reviews: 'OpenAI positions Luna for volume and latency; reserve context-heavy investigations for a larger tier.',
      cost: { input: 0.2, output: 1.2 },
      sources: [
        'https://openai.com/index/gpt-5-6/',
      ],
    },
  },
  {
    id: 'gpt-5.6-terra',
    vendor: 'gpt',
    profile: {
      strengths: 'Balanced everyday implementation, review and data analysis, with stronger long-context recall than Luna.',
      benchmarks: [
        'SWE-bench Pro 63.4% (OpenAI, July 2026)',
        'MRCR v2 256K–512K 89.6% (OpenAI, July 2026)',
      ],
      reviews: 'A middle tier for routine work; compare with newer GPT-6 Sol at the same input price.',
      cost: { input: 2, output: 12 },
      sources: [
        'https://openai.com/index/gpt-5-6/',
      ],
    },
  },
  {
    id: 'gpt-5.6-sol',
    vendor: 'gpt',
    profile: {
      strengths: 'Complex coding, terminal work and research that need sustained reasoning across a large context.',
      benchmarks: [
        'SWE-bench Pro 64.6% (OpenAI, July 2026)',
        'Terminal-Bench 2.1 88.8% (OpenAI, July 2026)',
      ],
      reviews: 'Cognition reported strong coding-agent cost efficiency in OpenAI’s launch testing. GPT-6 offers newer alternatives.',
      cost: { input: 4, output: 20 },
      sources: [
        'https://openai.com/index/gpt-5-6/',
        'https://openai.com/index/introducing-gpt-6-sol-and-luna/',
      ],
    },
  },
  {
    id: 'gpt-6-luna',
    vendor: 'gpt',
    profile: {
      strengths: 'High-volume coding and everyday agent tasks where low cost and speed matter. Supports a 1,050,000-token context and reasoning through max.',
      benchmarks: [
        'DeepSWE v1.1 66.6% at max (OpenAI, September 2026)',
      ],
      reviews: 'OpenAI reports stronger factuality and clearer communication than GPT-5.6 Luna. Independent long-running production evidence is still limited.',
      cost: { input: 0.1, output: 0.5 },
      sources: [
        'https://openai.com/index/introducing-gpt-6-sol-and-luna/',
        'https://developers.openai.com/api/docs/models/gpt-6-luna',
      ],
    },
  },
  {
    id: 'gpt-6-sol',
    vendor: 'gpt',
    profile: {
      strengths: 'Everyday coding, multi-step workflows and reviews that need more reasoning than the smallest tier at a moderate price. Supports a 1,050,000-token context and reasoning through max.',
      benchmarks: [
        'DeepSWE v1.1 68.8% at max (OpenAI, September 2026)',
        'Agents’ Last Exam V1 56.4% at max (OpenAI, September 2026)',
      ],
      reviews: 'OpenAI reports improvements in coding and factuality over GPT-5.6 Sol. Astra remains its recommendation for the hardest work.',
      cost: { input: 2, output: 10 },
      sources: [
        'https://openai.com/index/introducing-gpt-6-sol-and-luna/',
        'https://developers.openai.com/api/docs/models/gpt-6-sol',
      ],
    },
  },
  {
    id: 'gpt-6-astra',
    vendor: 'gpt',
    profile: {
      strengths: 'OpenAI’s strongest tier for demanding software engineering, scientific research, browsing and computer use. Use it when correctness and sustained reasoning justify the higher cost.',
      benchmarks: [
        'Terminal-Bench 4.0 57.9% at high (OpenAI, September 2026)',
        'FrontierCode 1.1 Main 53.3% (OpenAI, September 2026)',
        'Terminal-Bench Science 0.1 64.6% (OpenAI, September 2026)',
      ],
      reviews: 'OpenAI’s launch partners report fewer iterations on complex coding and professional workflows. Its evaluation results depend on effort, harness and safeguards.',
      cost: { input: 10, output: 50 },
      sources: [
        'https://openai.com/index/gpt-6-astra/',
      ],
    },
  },
  {
    id: 'claude-opus-5',
    vendor: 'claude',
    profile: {
      strengths: 'Complex agentic coding, debugging and professional work requiring sustained follow-through.',
      benchmarks: [
        'CursorBench 3.2 within 0.5 percentage points of Fable 5 at half the cost per task (Anthropic, July 2026)',
      ],
      reviews: 'Anthropic’s launch testing reports stronger engineering and computer use than Opus 4.8. Opus 5.5 is the newer, cheaper successor.',
      cost: { input: 5, output: 25 },
      sources: [
        'https://www.anthropic.com/news/claude-opus-5',
        'https://www.anthropic.com/claude/opus',
      ],
    },
  },
  {
    id: 'claude-sonnet-5',
    vendor: 'claude',
    profile: {
      strengths: 'Routine and moderately complex implementation, debugging and review with a balance of speed, intelligence and cost.',
      benchmarks: [
        'BrowseComp and OSWorld-Verified cost-performance curves improve over Sonnet 4.6 (Anthropic, July 2026)',
      ],
      reviews: 'Early partners report better task completion and checking of its own output. Anthropic made its introductory $2/$10 token pricing permanent.',
      cost: { input: 2, output: 10 },
      sources: [
        'https://www.anthropic.com/news/claude-sonnet-5',
      ],
    },
  },
  {
    id: 'claude-haiku-4-5',
    vendor: 'claude',
    profile: {
      strengths: 'Fast, bounded coding subtasks, lookups and responsive pair programming where latency matters.',
      benchmarks: [
        'SWE-bench Verified 73.3%, 50 trials with a bash/edit scaffold (Anthropic, October 2025)',
      ],
      reviews: 'Augment’s launch evaluation put it at 90% of Sonnet 4.5 on its coding tasks. It suits scoped delegation more than open-ended investigations.',
      cost: { input: 1, output: 5 },
      sources: [
        'https://www.anthropic.com/news/claude-haiku-4-5',
      ],
    },
  },
  {
    id: 'claude-fable-5-1',
    vendor: 'claude',
    profile: {
      strengths: 'Difficult root-cause investigations, long-running coding and research with many interacting constraints.',
      benchmarks: [
        'Terminal-Bench 4.0 55.8% (Anthropic, September 2026)',
        'Humanity’s Last Exam with tools 65.6% (Anthropic, September 2026)',
      ],
      reviews: 'Anthropic reports that Millennium used it to diagnose a rare crash other models had missed. Safeguards and fallback models affect some published scores; Opus 5.5 now offers a cheaper alternative.',
      cost: { input: 10, output: 50 },
      sources: [
        'https://www.anthropic.com/claude-fable-and-mythos-5-1',
      ],
    },
  },
  {
    id: 'claude-opus-5-5',
    vendor: 'claude',
    profile: {
      strengths: 'Large code migrations, audits, difficult debugging and long-running agent tasks that need frontier reasoning.',
      benchmarks: [
        'Terminal-Bench 4.0 66.4% at xhigh (Anthropic, September 2026)',
        'FrontierCode v1.1 Main 54.4% at max (Anthropic, September 2026)',
        'CursorBench 4.0 57.8% (Anthropic, September 2026)',
      ],
      reviews: 'Early testers report large migrations and audits completing with fewer tokens and steps. Anthropic reports roughly 40% lower typical task costs than Opus 5; some evaluations use fallback models when safeguards intervene.',
      cost: { input: 4, output: 20 },
      sources: [
        'https://www.anthropic.com/claude-opus-5-5',
        'https://www.anthropic.com/claude/opus',
      ],
    },
  },
];

const BY_ID = new Map(MODELS.map(model => [model.id, model]));

export function modelInfo(id: string): ModelInfo | undefined {
  return BY_ID.get(id);
}

export function modelIds(): string[] {
  return [...new Set(VENDORS.flatMap(modelsOf))];
}

function withoutQualifier(id: string): string {
  return id.toLocaleLowerCase().replace(/\[[^\]]+\]$/, '');
}

export function modelNamed(reference: string, ids: readonly string[] = modelIds()): string | undefined {
  const key = reference.toLocaleLowerCase();
  const exact = ids.find(id => id.toLocaleLowerCase() === key);
  if (exact) return exact;
  const family = withoutQualifier(reference);
  const aliases = new Set(ids.filter(id => withoutQualifier(id) === family));
  return aliases.size === 1 ? [...aliases][0] : undefined;
}

export function resolveModel(id: string): string | undefined {
  return modelNamed(id) ?? (BY_ID.has(id) ? id : undefined);
}

export function listedSpelling(id: string): string {
  return resolveModel(id) ?? id;
}

export function unavailableModelMessage(model: string): string {
  return `The model ${model} is no longer available. Pick another with /model.`;
}

export function modelsOf(vendor: Vendor): string[] {
  return (listedModels()[vendor] ?? []).map(model => model.id);
}

export function profiledModelsOf(vendor: Vendor): string[] {
  return MODELS.filter(model => model.vendor === vendor).map(model => model.id);
}

export function vendorOf(id: string): Vendor | undefined {
  return modelInfo(id)?.vendor ?? listedVendorOf(id);
}

export interface ListedModel {
  id: string;
  description: string;
}

export interface ModelFacts {
  efforts?: string[];
  defaultEffort?: ThinkingLevel;
  window?: number;
}

const LISTED_FILE_VERSION = 1;

interface Listed {
  byVendor: Partial<Record<Vendor, ListedModel[]>>;
  listedAt: Partial<Record<Vendor, number>>;
  askedAt: Partial<Record<Vendor, number>>;
  facts: Record<string, ModelFacts>;
}

function isListedModel(value: unknown): value is ListedModel {
  if (typeof value !== 'object' || value === null) return false;
  const model = value as Record<string, unknown>;
  return typeof model.id === 'string' && model.id.length > 0 && typeof model.description === 'string';
}

function isModelFacts(value: unknown): value is ModelFacts {
  if (typeof value !== 'object' || value === null) return false;
  const facts = value as Record<string, unknown>;
  return (facts.efforts === undefined || (Array.isArray(facts.efforts) && facts.efforts.every(level => typeof level === 'string')))
    && (facts.defaultEffort === undefined || typeof facts.defaultEffort === 'string')
    && (facts.window === undefined || (typeof facts.window === 'number' && facts.window > 0));
}

const listedFile = cachedJsonFile<Listed>('listed-models.json', stored => {
  const read = stored as {
    version?: unknown; vendors?: Record<string, unknown>; listedAt?: Record<string, unknown>;
    askedAt?: Record<string, unknown>; facts?: Record<string, unknown>;
  } | null;
  const listed: Listed = { byVendor: {}, listedAt: {}, askedAt: {}, facts: {} };
  if (read?.version !== LISTED_FILE_VERSION || !read.vendors) return listed;
  for (const vendor of VENDORS) {
    const models = read.vendors[vendor];
    if (Array.isArray(models)) listed.byVendor[vendor] = models.filter(isListedModel);
    const at = read.listedAt?.[vendor];
    if (typeof at === 'number') listed.listedAt[vendor] = at;
    const asked = read.askedAt?.[vendor];
    if (typeof asked === 'number') listed.askedAt[vendor] = asked;
  }
  for (const [id, value] of Object.entries(read.facts ?? {})) {
    if (!isModelFacts(value)) continue;
    const { defaultEffort, ...facts } = value;
    const level = parseThinkingLevel(defaultEffort);
    listed.facts[id] = level ? { ...facts, defaultEffort: level } : facts;
  }
  return listed;
}, listed => ({ version: LISTED_FILE_VERSION, vendors: listed.byVendor, listedAt: listed.listedAt, askedAt: listed.askedAt, facts: listed.facts }));

function listedModels(): Partial<Record<Vendor, ListedModel[]>> {
  return listedFile.read().byVendor;
}

export function modelsListedAt(vendor: Vendor): number | undefined {
  return listedFile.read().listedAt[vendor];
}

export function modelsAskedAt(vendor: Vendor): number | undefined {
  return listedFile.read().askedAt[vendor];
}

export function rememberAskingForModels(vendor: Vendor): void {
  listedFile.update(current => ({ ...current, askedAt: { ...current.askedAt, [vendor]: Date.now() } }));
}

export function modelFacts(id: string): ModelFacts {
  return listedFile.read().facts[id] ?? {};
}

// Claude's adapter reports a 200k placeholder until its first reply, so only grow the window.
export function rememberModelFacts(id: string, facts: ModelFacts): void {
  listedFile.update(current => {
    const previous = current.facts[id] ?? {};
    const next: ModelFacts = {
      ...previous,
      ...(facts.efforts ? { efforts: [...facts.efforts] } : {}),
      ...(facts.defaultEffort ? { defaultEffort: facts.defaultEffort } : {}),
      ...(facts.window && facts.window > (previous.window ?? 0) ? { window: facts.window } : {}),
    };
    if (JSON.stringify(next) === JSON.stringify(previous)) return current;
    return { ...current, facts: { ...current.facts, [id]: next } };
  });
}

function listedVendorOf(id: string): Vendor | undefined {
  const byVendor = listedModels();
  return VENDORS.find(vendor => byVendor[vendor]?.some(model => model.id === id));
}

export function listedDescription(id: string): string | undefined {
  const byVendor = listedModels();
  for (const vendor of VENDORS) {
    const model = byVendor[vendor]?.find(candidate => candidate.id === id);
    if (model) return model.description;
  }
  return undefined;
}

export function rememberListedModels(vendor: Vendor, models: readonly ListedModel[]): void {
  listedFile.update(current => ({
    ...current,
    byVendor: { ...current.byVendor, [vendor]: [...models] },
    listedAt: { ...current.listedAt, [vendor]: Date.now() },
  }));
}
