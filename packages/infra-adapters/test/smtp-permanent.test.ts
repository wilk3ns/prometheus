import { describe, expect, it } from 'vitest';
import { isPermanentRecipientRejection } from '../mail/smtp-permanent.js';

const to = 'Student@Example.com';
const rcpt = (over: Record<string, unknown> = {}) => ({
  code: 'EENVELOPE',
  command: 'RCPT TO:<student@example.com>',
  responseCode: 550,
  response: '550 5.1.1 <student@example.com>: Recipient address rejected',
  rejected: ['student@example.com'],
  ...over,
});

/** [T4-G6][M-l][consult-2 Q2] permanent = recipient-scoped hard bounce only. */
describe('[Q2] SMTP permanent recipient rejection', () => {
  it.each([550, 551, 552, 553, 556])('RCPT TO %i is permanent', (responseCode) => {
    expect(isPermanentRecipientRejection(rcpt({ responseCode, response: `${responseCode}` }), to)).toBe(true);
  });
  it.each(['5.1.1', '5.1.2', '5.1.10', '5.2.1', '5.2.2'])('enhanced %s is permanent', (e) => {
    expect(isPermanentRecipientRejection(rcpt({ response: `550 ${e} gone` }), to)).toBe(true);
  });
  it.each([
    ['4xx at RCPT', { responseCode: 450, response: '450 4.2.0 try later' }],
    ['5.7.1 policy / reputation', { response: '550 5.7.1 blocked by policy' }],
    ['5.3.4 message too big', { response: '552 5.3.4 too big' }],
    ['5.4.x routing', { response: '550 5.4.1 no route' }],
    ['5.5.x protocol', { response: '553 5.5.4 bad syntax' }],
    ['reply 554', { responseCode: 554, response: '554 transaction failed' }],
    ['AUTH failure', { code: 'EAUTH', command: 'AUTH PLAIN', responseCode: 535, response: '535 5.7.8 bad' }],
    ['MAIL FROM rejection', { command: 'MAIL FROM:<a@b.c>' }],
    ['DATA stage', { code: 'EMESSAGE', command: 'DATA' }],
    ['connection', { code: 'ECONNECTION', command: 'CONN' }],
    ['timeout', { code: 'ETIMEDOUT' }],
    ['another recipient rejected', { rejected: ['someone-else@example.com'] }],
  ])('%s is transient', (_n, over) => {
    expect(isPermanentRecipientRejection(rcpt(over), to)).toBe(false);
  });
  it('an error without any shape is transient', () => {
    expect(isPermanentRecipientRejection({}, to)).toBe(false);
  });
});
