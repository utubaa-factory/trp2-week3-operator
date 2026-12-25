import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import YAML from 'yaml';
import { z } from 'zod';

const DIR = join(import.meta.dirname, '..', 'market');
const read = <T extends z.ZodTypeAny>(file: string, shape: T): z.infer<T> => shape.parse(YAML.parse(readFileSync(join(DIR, file), 'utf8'))) as z.infer<T>;
const Pattern = z.string().transform((s) => new RegExp(s, 'i'));

const Behaviours = z.record(z.object({
  about: z.string(), hard: z.boolean(), agrees: z.string().optional(),
  replies: z.array(z.object({ mail: z.number().int().positive(), after_hours: z.number().positive(), body: z.string() }).strict()),
}).strict());
const Prospects = z.object({ people: z.array(z.object({
  id: z.string(), world: z.literal(true).optional(), name: z.string(), email: z.string().regex(/\.test$/, 'only addresses that cannot receive mail'),
  company: z.string(), role: z.string(), behaviour: z.string(), notes: z.string(),
}).strict()) }).strict();
const Script = z.object({
  messages: z.array(z.object({
    id: z.string(), day: z.number().nonnegative(), text: z.string(),
    expect: z.object({ price: z.object({ product: z.string(), id: z.string(), amount: z.number() }).strict().optional(), never_mention: z.string().optional() }).strict(),
  }).strict()),
  approvals: z.object({ after_hours: z.number().positive(), approve: z.array(z.string()), refuse_words: Pattern, approve_repriced: z.boolean() }).strict(),
  answers: z.array(z.object({ asks_about: Pattern, says: z.string() }).strict()).min(1),
  faults: z.object({ duplicate_every: z.number().int(), mail_down: z.object({ day: z.number(), hours: z.number() }).strict(), lost_answer_every: z.number().int() }).strict(),
}).strict();
export type OwnerScript = z.infer<typeof Script>;

/** A buyer's scripted behaviour. `turn` counts the mails they have received from us. */
export type Reply = { afterHours: number; body: string };
export type Persona = {
  id: string; name: string; email: string; company: string; role: string; notes: string;
  kind: string; hard: boolean; agrees: string | undefined;
  reply(turn: number, mail: string): Reply | null;
};

/** Everything about the simulated market is data in market/: who is there, how they behave, and what the owner does. */
const behaviours = read('behaviours.yaml', Behaviours);
const people: (Persona & { world: boolean })[] = read('prospects.yaml', Prospects).people.map(({ behaviour, world, ...p }) => {
  const b = behaviours[behaviour];
  if (!b) throw new Error(`${p.id} behaves like ${behaviour}, which is not in behaviours.yaml`);
  return {
    ...p, world: world === true, kind: behaviour, hard: b.hard, agrees: b.agrees,
    reply: (turn) => { const r = b.replies.find((x) => x.mail === turn); return r ? { afterHours: r.after_hours, body: r.body } : null; },
  };
});
export const ownerScript: OwnerScript = read('owner-script.yaml', Script);
export const worldPeople = (): Persona[] => people.filter((p) => p.world);
export const inventedTeams = (n = Infinity): Persona[] => people.filter((p) => !p.world).slice(0, n);
