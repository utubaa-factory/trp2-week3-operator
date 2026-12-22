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
export const OPERATORS = ['equal', 'notEqual', 'greaterThan', 'lessThan', 'in', 'notIn'] as const;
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

export const Owner = z
  .object({
    id: Id,
    name: z.string(),
    currency: z.string().length(3),
    goal: z.object({ measure: z.string(), target: z.number().int().positive(), window_weeks: z.number().positive() }).strict(),
    secondary_measure: z.string().optional(),
    voice: z.string(),
  })
  .strict();

export const Product = z
  .object({
    id: Id,
    title: z.string(),
    status: z.enum(['active', 'paused']),
    delivery_channel: z.string(),
    prices: z.array(z.object({ id: Id, amount: z.number().nonnegative(), terms: z.string() }).strict()).min(1),
    evidence: z.array(z.object({ id: Id, claim: z.string(), file: z.string() }).strict()),
    limits: z.array(z.string()),
  })
  .strict();
export type Product = z.infer<typeof Product>;

/** A rule without `when` is guidance for the agents' context; the gate enforces the rest. */
export const Rule = z
  .object({ id: Id, text: z.string(), when: Condition.optional(), tier: Tier.optional() })
  .strict()
  .refine((r) => (r.when === undefined) === (r.tier === undefined), 'when and tier go together');
export type Rule = z.infer<typeof Rule>;

export const Actions = z
  .object({
    id: Id,
    actions: z.record(z.object({ tier: Tier, contacts_person: z.boolean(), service: z.string() }).strict()),
  })
  .strict();
export type Actions = z.infer<typeof Actions>;

export const KINDS = { owner: Owner, products: Product, rules: Rule, actions: Actions } as const;
export type Kind = keyof typeof KINDS;
export type EntryOf<K extends Kind> = z.infer<(typeof KINDS)[K]>;
