import { z } from 'zod';

export const TIERS = ['act', 'act_and_tell', 'wait_for_owner', 'never'] as const;
export const Tier = z.enum(TIERS);
export type Tier = z.infer<typeof Tier>;

const Id = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/);

export type Condition =
  | { all: Condition[] }
  | { any: Condition[] }
  | { not: Condition }
  | { fact: string; operator: Operator; value: string | number | boolean | (string | number)[] };
export const OPERATORS = ['equal', 'notEqual', 'greaterThan', 'lessThan', 'in', 'notIn', 'contains'] as const;
export type Operator = (typeof OPERATORS)[number];

/** Same shape as json-rules-engine conditions, so a rule file could move to that library unchanged. */
export const Condition: z.ZodType<Condition> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(Condition).min(1) }).strict(),
    z.object({ any: z.array(Condition).min(1) }).strict(),
    z.object({ not: Condition }).strict(),
    z
      .object({
        fact: z.string(),
        operator: z.enum(OPERATORS),
        value: z.union([z.string(), z.number(), z.boolean(), z.array(z.union([z.string(), z.number()]))]),
      })
      .strict(),
  ]),
);

const Words = z.array(z.string().min(2)).min(1);
/** Which words of a customer count as a clear yes. A sentence needs a verb and a thing, or one of `says`. */
export const Agreement = z.object({ stage: z.string(), verbs: Words, things: Words, says: Words, unless: Words, asks: Words, yes: Words, first: Words, /** Left out before we look: "book a call and order the pilot" is about both. */ aside: Words.optional() }).strict();
export type Agreement = z.infer<typeof Agreement>;

/** Words that state something as a fact. `unless`: a sentence with one of these does not state it. */
const Statement = z.object({ says: Words, unless: Words }).strict();
export type Statement = z.infer<typeof Statement>;
/** Whose wish to be left alone is it? `others` and `news` point to somebody else, `self` to the writer, `invites` asks for an answer unless one of `denies` is with it. */
const OptOutWords = z.object({ self: Words, others: Words, news: Words, invites: Words, denies: Words }).strict();
export type OptOutWords = z.infer<typeof OptOutWords>;
/** How a rule in plain words asks for a yes first: one sentence with a demand, a word for approval and the thing, and none of `unless`. */
/** `sizes`: is this also held to a rule for companies of some size, only to those, or never? */
const AsksFirst = z.object({ demands: Words, approval: Words, things: Words, unless: Words, sizes: z.enum(['also', 'only', 'never']).default('also') }).strict();
export type AsksFirst = z.infer<typeof AsksFirst>;
/** The chance that someone who enters a stage reaches `target` within `within_days`. `prior` is a guess worth `prior_weight` real outcomes. */
const Forecasts = z.object({ target: z.string(), within_days: z.number().positive(), prior_weight: z.number().positive(), prior: z.record(z.number().min(0).max(1)) }).strict();

export const Owner = z
  .object({
    id: Id,
    name: z.string(),
    currency: z.string().length(3),
    goal: z.object({ measure: z.string(), target: z.number().int().positive(), window_weeks: z.number().positive() }).strict(),
    secondary_measure: z.string().optional(),
    voice: z.string(),
    pipeline: z
      .object({
        stages: z.array(z.string()).min(2),
        closed: z.array(z.string()),
        opted_out: z.string(),
        /** Where someone goes whom only the owner can help. */
        handed_over: z.string().optional(),
        moves: z.record(z.string()),
        order_status: z.record(z.string()),
        set_by_agents: z.array(z.string()),
        from: z.record(z.array(z.string())),
        agreement: Agreement,
        start_news: Statement.optional(),
        call_request: Statement.optional(),
      })
      .strict()
      .refine((p) => [...p.closed, p.opted_out, ...(p.handed_over ? [p.handed_over] : []), p.agreement.stage, ...Object.values(p.moves), ...Object.values(p.order_status), ...p.set_by_agents, ...Object.keys(p.from), ...Object.values(p.from).flat()].every((s) => p.stages.includes(s)), 'every named stage must be in stages'),
    attachment_news: Statement.optional(),
    promises: Statement.optional(),
    opt_out_words: OptOutWords,
    /** How someone says that we already agreed to better terms. If we have no record of it, the owner gets them. */
    claimed_deal: z.object({ says: Words, about: Words, unless: Words }).strict().optional(),
    follow_up: z.object({ after_hours: z.array(z.number().positive()) }).strict(),
    forecasts: Forecasts.optional(),
    approvals: z.object({ valid_hours: z.number().positive() }).strict(),
    /** May someone who agreed at an old price keep it, if the owner says yes? False: only prices in force. */
    honor_old_quotes: z.boolean().default(true),
  })
  .strict();
export type Owner = z.infer<typeof Owner>;

export const Product = z
  .object({
    id: Id,
    title: z.string(),
    status: z.enum(['active', 'paused']),
    delivery_channel: z.string(),
    /** For the offer document: who it is for and what they get. */
    for: z.string().optional(),
    delivers: z.string().optional(),
    prices: z.array(z.object({ id: Id, amount: z.number().nonnegative(), says: z.string().min(1), terms: z.string() }).strict()).min(1),
    evidence: z.array(z.object({ id: Id, claim: z.string(), file: z.string() }).strict()),
    limits: z.array(z.object({ text: z.string(), terms: z.array(z.string().min(3)).default([]) }).strict()),
  })
  .strict();
export type Product = z.infer<typeof Product>;

/**
 * A rule without `when` is guidance for the agents' context; the gate enforces the rest. A locked rule cannot change during a run.
 * `owner` is the owner entry that answers for it. `scope` is the whole business, or one product as `product:<id>`.
 */
export const Rule = z
  .object({ id: Id, text: z.string(), owner: Id.optional(), scope: z.string().regex(/^(business|product:[A-Za-z0-9-]+)$/).optional(), when: Condition.optional(), tier: Tier.optional(), locked: z.boolean().optional() })
  .strict()
  .refine((r) => (r.when === undefined) === (r.tier === undefined), 'when and tier go together');
export type Rule = z.infer<typeof Rule>;
/** The product a rule is limited to, or undefined when it covers the whole business. */
export const ruleProduct = (r: Pick<Rule, 'scope'>): string | undefined => (r.scope?.startsWith('product:') ? r.scope.slice('product:'.length) : undefined);

export const Actions = z
  .object({
    id: Id,
    actions: z.record(z.object({ tier: Tier, contacts_person: z.boolean(), public: z.boolean().default(false), service: z.string(), channels: z.record(z.string()).optional(), if_yes: z.string().optional(), if_no: z.string().optional(),
      /** Waits for the owner whenever a rule in force says so in words, whatever the tier. */
      asks_first: AsksFirst.optional() }).strict()),
  })
  .strict();
export type Actions = z.infer<typeof Actions>;

/** Approved wording for people who have not written to us. {{name}} and {{company}} are filled in per person, prices when it is sent. */
export const Template = z
  .object({ id: Id, purpose: Id, subject: z.string().min(1), body: z.string().min(1), product_id: Id.optional(), claims: z.array(z.string()).default([]) })
  .strict();
export type Template = z.infer<typeof Template>;

export const SOURCES = ['owner', 'offer', 'rules', 'templates', 'prospect', 'commitments', 'thread', 'pipeline'] as const;
export const Agent = z
  .object({
    id: Id,
    extends: Id.optional(),
    abstract: z.boolean().default(false),
    role: z.string(),
    goal: z.string(),
    model_role: z.string().default('fast'),
    max_turns: z.number().int().min(1).max(10).default(4),
    max_output_tokens: z.number().int().positive().default(2000),
    /** What happened is shown up to this size; of something longer, the beginning and the end. */
    max_trigger_tokens: z.number().int().positive().default(3000),
    tools: z.array(z.string()).default([]),
    context: z.array(z.object({ source: z.enum(SOURCES), max_tokens: z.number().int().positive() }).strict()).default([]),
    triggers: z.array(z.string()).default([]),
    instructions: z.string().min(1),
  })
  .strict();
export type Agent = z.infer<typeof Agent>;

export const Models = z
  .object({
    id: Id,
    providers: z.record(z.object({ base_url: z.string().url(), key_env: z.string(), foreign_call_signature: z.string().optional() }).strict()),
    models: z.record(
      z.object({ provider: z.string(), model: z.string(), rpm: z.number().positive(), rpd: z.number().positive(), tpm: z.number().positive().optional(), reasoning_effort: z.string().optional(), thinking_tokens: z.number().int().positive().optional(), usd_in: z.number(), usd_out: z.number() }).strict(),
    ),
    roles: z.record(z.array(z.string()).min(1)),
    /** Unusable answers to one event before the owner is asked. */
    bad_answer_tries: z.number().int().positive().default(4),
  })
  .strict()
  .refine((m) => Object.values(m.models).every((x) => m.providers[x.provider]), 'unknown provider')
  .refine((m) => Object.values(m.roles).flat().every((x) => m.models[x]), 'unknown model in roles');
export type Models = z.infer<typeof Models>;

const Need = z
  .object({
    /** Reads only: may try several tools. */
    read: z.boolean().default(false),
    /** Work goes on without it, and the owner is not asked each time it is missing. */
    optional: z.boolean().default(false),
    verbs: z.array(z.string()).min(1), things: z.array(z.string()).min(1), not: z.array(z.string()).default([]),
    must: z.array(z.string()), sometimes: z.array(z.string()).default([]),
    fields: z.record(z.array(z.string()).min(1)),
  })
  .strict();
export type Need = z.infer<typeof Need>;
/** How to recognise the tools of a world we have not seen, and which need each action has. */
export const WorldNeeds = z
  .object({ id: Id, retryable: z.array(z.string()), too_early: z.array(z.string()).default([]), needs: z.record(Need), actions: z.record(z.string()),
    /** After a write: the read that shows it, the fact it is found by, and the facts that must be the same there. */
    checks: z.record(z.object({ need: z.string(), by: z.string().optional(), same: z.array(z.string()).min(1) }).strict()).default({}),
    /** Our stages in the world's words, the best first, and the reason we give. */
    stages: z.record(z.object({ as: z.array(z.string()), reason: z.string() }).strict()).default({}),
    /** What the owner's own people are asked before any work. */
    questions: z.array(z.string().max(500)).default([]),
    distrust: z.array(z.string().min(3)).default([]),
    /** What a world with its own products and people changes in our entries. */
    run: z.object({ delivery_channel: z.string(), leads_start_at: z.string().optional(), /** Public posts written in one run, if the owner has a channel for them. */ posts: z.number().int().nonnegative().default(0), /** While spending does not pay back, more posts are tried: at most this many in all, this many days apart. */ posts_max: z.number().int().nonnegative().default(0), posts_apart_days: z.number().positive().default(3), owner: z.record(z.unknown()).default({}), tiers: z.record(Tier).default({}), texts: z.record(z.string()).default({}), actions: z.record(Tier).default({}) }).strict().optional() })
  .strict()
  .refine((w) => [...Object.values(w.actions), ...Object.values(w.checks).map((c) => c.need)].every((n) => w.needs[n]), 'an action needs something that is not described');
export type WorldNeeds = z.infer<typeof WorldNeeds>;

export const KINDS = { owner: Owner, products: Product, rules: Rule, actions: Actions, agents: Agent, models: Models, templates: Template, world: WorldNeeds } as const;
export type Kind = keyof typeof KINDS;
export type EntryOf<K extends Kind> = z.infer<(typeof KINDS)[K]>;
