import { describe, expect, it } from 'vitest';
import { mail, S, setup } from './helpers.ts';

const tier = (body: string) => setup().engine.outbox.preview(S, mail({ payload: { body } })).tier;

describe('from the second real-model week: a mail said files were attached, and none were', () => {
  it.each(['I have attached the initial access details and the list of the first tickets.', 'Please find attached our plan.', 'The attached file lists the changes.', 'See the attachment for details.'])('is refused: %s', (body) => expect(tier(body)).toBe('never'));
  it.each(['I cannot attach files to these mails.', 'I have not attached anything.', 'No strings attached.', 'Which tickets should we start with?'])('may go out: %s', (body) => expect(tier(body)).toBe('act'));
});
