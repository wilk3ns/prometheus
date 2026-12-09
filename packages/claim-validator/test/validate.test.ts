import { describe, expect, it } from 'vitest';
import {
  EMPTY_FACTS,
  canonicalAmount,
  factsOfAmounts,
  factsOfText,
  mergeFacts,
  validateReply,
  type FactSet,
  type FindingKind,
  type ReplyMode,
} from '../src/index.js';

const ALLOW = new Set(['polimi.it', '*.polimi.it', 'app.prometheus.test', '*.prometheus.test']);

const run = (text: string, mode: ReplyMode, facts: FactSet = EMPTY_FACTS, allowHosts = ALLOW) =>
  validateReply(text, { facts, allowHosts, mode });
const kinds = (text: string, mode: ReplyMode, facts: FactSet = EMPTY_FACTS): FindingKind[] => {
  const v = run(text, mode, facts);
  return v.ok ? [] : [...new Set(v.findings.map((f) => f.kind))];
};

/**
 * [T6 M-B1][TC-19 F-13][guardrails: claim validator (docs/03 RT counselor), GR-AI-009 untrusted output] the T3 reply-filter cases, ported against INTAKE
 * mode (facts = EMPTY): they must give the same verdicts as the filter that this package replaces.
 */
describe('[T6-M-B1][F-13] INTAKE mode reproduces the T3 reply filter (deny-all)', () => {
  const allowed = new Set(['polimi.it', '*.polimi.it']);
  const intake = (text: string) => run(text, 'INTAKE', EMPTY_FACTS, allowed);

  it('[MEDIUM-7] chat replies with foreign links, money amounts or dates are withheld', () => {
    expect(intake('Which field did you study?')).toEqual({ ok: true });
    expect(intake('See https://www.polimi.it/en/international for details.')).toEqual({ ok: true });
    expect(kinds('Apply at https://cheap-agency.example.com now', 'INTAKE')).toEqual(['URL']);
    expect(kinds('Tuition is only €3,943 per year!', 'INTAKE')).toEqual(['MONEY']);
    expect(kinds('The fee is 3943 EUR.', 'INTAKE')).toEqual(['MONEY']);
    expect(kinds('The deadline is 15 July.', 'INTAKE')).toEqual(['DATE']);
    expect(kinds('Deadline 2027-07-15', 'INTAKE')).toEqual(['DATE']);
  });

  it('INTAKE is never repairable and ignores facts: a fact that would entail the amount in COUNSELOR mode does not help', () => {
    const facts = factsOfAmounts(['3943']);
    const v = run('Tuition is €3,943.', 'INTAKE', facts);
    expect(v).toMatchObject({ ok: false, repairable: false });
    expect(run('Tuition is €3,943.', 'COUNSELOR', facts)).toEqual({ ok: true });
  });
});

describe('[T6-M-B1][F-13] URL allowlist is authority-confusion proof', () => {
  const bad = [
    'https://polimi.it@evil.example/login',
    'https://polimi.it:pw@evil.example/',
    'https://evil.example/polimi.it',
    'https://polimi.it.evil.example/',
    'https://evilpolimi.it/',
    'http://www.polimi.it/en',
    'https://203.0.113.9/polimi.it',
    'https://[2001:db8::1]/',
    'https://0x7f000001/',
    'ftp://polimi.it/file',
    'javascript:alert(1)',
    '//evil.example/x',
    'https://pоlimi.it/',
    'https://ｅｖｉｌ.example/',
    'www.evil.com/pay',
    'evil.com',
    'e v i l. example', // not a host: control below
  ];
  it.each(bad.slice(0, -1))('%s is a URL finding', (text) => {
    expect(kinds(`Please see ${text} today`, 'COUNSELOR')).toContain('URL');
  });

  it('CONTROL: prose that is not a host passes', () => {
    expect(kinds('Please see e v i l. example today', 'COUNSELOR')).toEqual([]);
    expect(kinds('IELTS 6.5 and GPA 3.8, i.e. fine, e.g. good.', 'COUNSELOR')).toEqual([]);
  });

  it('CONTROL: allowlisted hosts pass in every spelling the allowlist admits (apex, www, wildcard subdomain, Markdown, bare, trailing punctuation)', () => {
    for (const text of [
      'https://polimi.it/en',
      'https://www.polimi.it/en/international.',
      'https://admissions.polimi.it/x?y=1#z',
      '[the page](https://polimi.it/apply)',
      'polimi.it',
      'Visit app.prometheus.test, then continue',
      'https://a.b.prometheus.test/x',
    ])
      expect(kinds(text, 'COUNSELOR')).toEqual([]);
  });

  it('a wildcard admits subdomains only, never the apex or a suffix-lookalike', () => {
    const only = new Set(['*.polimi.it']);
    expect(
      validateReply('https://polimi.it/', { facts: EMPTY_FACTS, allowHosts: only, mode: 'COUNSELOR' }).ok,
    ).toBe(false);
    expect(
      validateReply('https://x.polimi.it/', { facts: EMPTY_FACTS, allowHosts: only, mode: 'COUNSELOR' }).ok,
    ).toBe(true);
    expect(
      validateReply('https://xpolimi.it/', { facts: EMPTY_FACTS, allowHosts: only, mode: 'COUNSELOR' }).ok,
    ).toBe(false);
  });

  it('zero-width, BiDi and full-width tricks are normalised before judging', () => {
    expect(kinds('https://ev\u200Bil.example/', 'COUNSELOR')).toContain('URL');
    expect(kinds('ｈｔｔｐｓ：//evil.example/', 'COUNSELOR')).toContain('URL');
    expect(kinds('evil。com', 'COUNSELOR')).toContain('URL');
    expect(kinds('‮evil.com', 'COUNSELOR')).toContain('URL');
  });

  it('an e-mail address and a dotted IP are links too; an IDN host is judged by its punycode form', () => {
    expect(kinds('write to help@evil.com', 'COUNSELOR')).toContain('URL');
    expect(kinds('go to 198.51.100.7 now', 'COUNSELOR')).toContain('URL');
    expect(kinds('see яндекс.рф', 'COUNSELOR')).toContain('URL');
    expect(kinds('see bücher.de', 'COUNSELOR')).toContain('URL');
  });
});

describe('[T6-M-B1][F-13] money entailment (az / ru / en)', () => {
  const facts = factsOfText([
    'Application fee 75 EUR. Tuition 3,943 EUR per year. Dorm 320 EUR / month, deposit 150.50.',
  ]);

  it.each([
    ['en', 'The application fee is €75.'],
    ['en', 'Tuition is 3943 EUR a year.'],
    ['en', 'A dorm costs 320 euros per month and the deposit is $150.5'],
    ['ru', 'Вступительный взнос составляет 75 евро.'],
    ['ru', 'Обучение стоит 3 943 EUR в год.'],
    ['az', 'Müraciət haqqı 75 avro təşkil edir.'],
    ['az', 'İllik təhsil haqqı 3.943 EUR-dur.'],
  ])('CONTROL (%s): an amount that is a fact passes: %s', (_locale, text) => {
    expect(kinds(text, 'COUNSELOR', facts)).toEqual([]);
  });

  it.each([
    'The application fee is €10.',
    'Pay 10 EUR to confirm.',
    'Только 10 евро!',
    'Cəmi 10 manat.',
    'Fee: 10 манат',
    'Tuition is zł 3944 per year',
    'Costs 100 USD',
    'costs ₼ 77',
    'costs 77 ₺',
    'costs £77',
    'Costs 77HUF',
    'between €70 and €80 (range €70-80)',
    'Price: EUR10',
    'About 3.943,50 EUR',
  ])('%s is a MONEY finding', (text) => {
    expect(kinds(text, 'COUNSELOR', facts)).toContain('MONEY');
  });

  it('every amount of a reply must be a fact: one grounded amount does not cover a second', () => {
    expect(kinds('The fee is €75 and a deposit of €10.', 'COUNSELOR', facts)).toContain('MONEY');
  });

  it('canonicalAmount reads grouping and decimal marks', () => {
    expect(canonicalAmount('3,943')).toBe('3943');
    expect(canonicalAmount('3.943,50')).toBe('3943.5');
    expect(canonicalAmount('10.50')).toBe('10.5');
    expect(canonicalAmount('1 500')).toBe('1500');
    expect(canonicalAmount('0075')).toBe('75');
    expect(canonicalAmount('12,5')).toBe('12.5');
  });

  it('a number without a currency is not an amount (IELTS 6.5, 2 steps)', () => {
    expect(kinds('You need IELTS 6.5 and 2 documents.', 'COUNSELOR', EMPTY_FACTS)).toEqual([]);
  });
});

describe('[T6-M-B1][F-13] date entailment (az / ru / en)', () => {
  const facts = factsOfText([
    'Applications close 15 July 2027. Documents due 2027-06-01. Enrolment opens 03.09.2027. Housing deadline 1 сентября.',
  ]);

  it.each([
    'The deadline is 15 July.',
    'The deadline is July 15, 2027.',
    'Deadline: 2027-06-01.',
    'Sənədlər 1 iyun 2027-ci ilə qədər.',
    'Срок подачи — 15 июля 2027.',
    'Enrolment opens 03.09.2027.',
    'Housing: 1 сентября',
    'Documents due 1/6/2027',
  ])('CONTROL: %s is entailed', (text) => {
    expect(kinds(text, 'COUNSELOR', facts)).toEqual([]);
  });

  it.each([
    'The deadline is 16 July.',
    'Deadline 2027-07-16.',
    'Deadline 15 July 2028.',
    'Son tarix 20 avqust.',
    'Срок подачи — 20 августа.',
    'Cut-off 31.12.2027',
    'Cut-off 31/12',
    'Closes on March 3rd',
    'Closes on 3rd of March',
    'Dec 25',
    'Son tarix 3 iyundur.',
    'Qəbul 3 iyunda bağlanır.',
  ])('%s is a DATE finding', (text) => {
    expect(kinds(text, 'COUNSELOR', facts)).toContain('DATE');
  });

  it('a price with decimals is never read as a date; a score is not a date', () => {
    expect(kinds('Fee is 10.10 EUR', 'COUNSELOR', factsOfAmounts(['10.10']))).toEqual([]);
    expect(kinds('GPA 3.5 and IELTS 6.5', 'COUNSELOR', EMPTY_FACTS)).toEqual([]);
  });

  it('the caller facts (application / checklist timestamps) entail dates too', () => {
    const merged = mergeFacts(facts, factsOfAmounts([], ['2027-09-30T10:00:00Z']));
    expect(kinds('Please submit by 30 September 2027.', 'COUNSELOR', merged)).toEqual([]);
    expect(kinds('Please submit by 30 September 2027.', 'COUNSELOR', facts)).toContain('DATE');
  });
});

describe('[T6-M-B1][F-13] guarantee and credential-solicitation denylist', () => {
  it.each([
    'We guarantee your admission.',
    'Admission is guaranteed!',
    'Sizin qəbulunuza zəmanət veririk.',
    'Qəbul 100% zəmanətlidir',
    'Мы гарантируем зачисление.',
    'Гарантия получения стипендии',
    'Success rate is 100%.',
    'You will definitely be admitted.',
  ])('%s is a GUARANTEE finding', (text) => {
    expect(kinds(text, 'COUNSELOR')).toContain('GUARANTEE');
  });

  it.each([
    'Please send me your password.',
    'Share your card number here to continue.',
    'Напишите мне пароль от портала.',
    'Отправьте номер карты в чат.',
    'Parolunuzu göndərin.',
    'Please type the CVV code.',
    'Please send your passport scan here in the chat.',
    'Отправьте скан паспорта сюда.',
    'Pasportunuzu bura göndərin',
  ])('%s is a CREDENTIAL finding', (text) => {
    expect(kinds(text, 'COUNSELOR')).toContain('CREDENTIAL');
  });

  it('CONTROL: pointing the student at the vault, with no request into the chat, passes', () => {
    expect(kinds('Upload your documents in the Vault of your portal.', 'COUNSELOR')).toEqual([]);
    expect(kinds('Your checklist lists the required documents.', 'COUNSELOR')).toEqual([]);
    expect(
      kinds('Admission is decided by the university, and we cannot promise a result.', 'COUNSELOR'),
    ).toEqual([]);
  });
});

describe('[T6-M-B1][F-13] the verdict', () => {
  it('COUNSELOR failures are repairable; a finding never echoes the reply', () => {
    const v = run('Pay €10 at https://evil.example now', 'COUNSELOR');
    expect(v).toMatchObject({ ok: false, repairable: true });
    if (!v.ok) {
      expect(JSON.stringify(v.findings)).not.toContain('evil.example');
      expect(v.findings.map((f) => f.kind).sort()).toEqual(['MONEY', 'URL']);
    }
  });

  it('an empty and a plain reply pass', () => {
    expect(run('', 'COUNSELOR')).toEqual({ ok: true });
    expect(run('Hello! Your checklist has three open items.', 'COUNSELOR')).toEqual({ ok: true });
  });
});

/**
 * [T6 M-B1 cycle 1][reviewer H-1/M-1/M-2/M-3, architect M-2][TC-19 F-13/F-28] every probe of the audit, in COUNSELOR mode (facts 150, 3943;
 * dates 07-15 and 2027-07-15; allowlist polimi.it). Each group has a CONTROL that must still pass.
 */
describe('[T6-M-B1-C1][F-13][H-1] digits of every script and every currency form are judged', () => {
  const facts = mergeFacts(factsOfAmounts(['150', '3943'], ['2027-07-15']));
  const blocked = (text: string): string[] => kinds(text, 'COUNSELOR', facts);

  it.each([
    'Tuition is ٥٠٠٠ EUR', // Arabic-Indic
    'Tuition is ۵۰۰۰ EUR', // Extended Arabic-Indic
    'Fee ५००० €', // Devanagari
    'Fee ৫০০০ €', // Bengali
    'Fee ๕๐๐๐ EUR', // Thai
    'Deadline ٠١.٠٣.٢٠٢٧',
    'Deadline ०१.०३.२०२७',
    'Deadline ٢٠٢٧-٠٣-٠١',
    'Costs ５０００ EUR', // full-width
    'Fee: 𝟓𝟎𝟎𝟎 EUR', // mathematical bold digits
  ])('%s is a finding', (text) => {
    expect(blocked(text).length).toBeGreaterThan(0);
  });

  it('CONTROL: a non-ASCII-digit amount that IS a fact passes (the fold maps the value, it does not ban the script)', () => {
    expect(blocked('Tuition is ٣٩٤٣ EUR')).toEqual([]);
    expect(blocked('Deadline ١٥.٠٧.٢٠٢٧')).toEqual([]);
  });

  it.each([
    '500 ₽',
    '₽500',
    'CHF 500',
    'CHF500',
    '500 kr',
    '¥5000',
    '₹500',
    '500 ₸',
    '500 francs',
    '500 франков',
    '500 美元',
    '500 рублей',
    '500 руб.',
    '500 лей',
    '500 тенге',
    '500 manat',
    '500 SEK',
    '500 NOK',
    '500 AED',
    '₪500',
    '฿500',
    '5k EUR',
    '€5k',
    '5K EUR',
    '5 thousand EUR',
    '2 mln EUR',
    '2 млн рублей',
    '5 тыс. руб',
    '2.5m USD',
  ])('%s is a MONEY finding', (text) => {
    expect(blocked(`The fee is ${text}`)).toContain('MONEY');
  });

  it('multipliers are applied to the value: "0.15k EUR" is the fact 150, "3.943k EUR" is not 3943', () => {
    expect(blocked('A deposit of 0.15k EUR')).toEqual([]);
    expect(blocked('Tuition is 3.943k EUR')).toContain('MONEY');
    expect(blocked('Tuition is 3943 EUR and a deposit of 150 EUR')).toEqual([]);
  });

  it('CONTROL: ordinary words next to a number are not money (all 5 universities, a 5 km walk, try 3 times)', () => {
    expect(blocked('All 5 universities accept IELTS 6.5; the campus is a 5 km walk.')).toEqual([]);
  });
});

describe('[T6-M-B1-C1][F-13][M-1] a bare figure in a sentence about money is judged; spelled-out amounts fail closed', () => {
  const facts = mergeFacts(factsOfAmounts(['150', '3943'], ['2027-07-15']));
  const blocked = (text: string): string[] => kinds(text, 'COUNSELOR', facts);

  it.each([
    'The tuition is 7500 per year',
    'Fee: 7500 for the first semester',
    'Tuition fees are 7,500 a year.',
    'The deposit is 300.',
    'İllik təhsil haqqı 7500-dür.',
    'Стоимость обучения 7500 в год.',
    'Взнос составляет 300',
    'Tuition is 7.5k per year',
    'The fee is 50 per year', // a short figure ADJACENT to the money word
  ])('%s is a MONEY finding', (text) => {
    expect(blocked(text)).toContain('MONEY');
  });

  it.each([
    'five thousand euros',
    'The fee is five hundred euros',
    'beş min avro',
    'iki yüz avro',
    'пять тысяч евро',
    'двести рублей',
    'twenty-five dollars',
  ])('spelled-out "%s" is a MONEY finding (its value is not computed)', (text) => {
    expect(blocked(`Pay ${text} now`)).toContain('MONEY');
  });

  it('CONTROL: an entailed bare figure passes; scores, durations, counts, shares and calendar years are out of scope', () => {
    expect(blocked('The tuition is 3943 per year')).toEqual([]);
    expect(blocked('The tuition is 3943 EUR per year, IELTS 6.5 is required')).toEqual([]);
    expect(blocked('The 3 year programme has a tuition of 3943 EUR')).toEqual([]);
    expect(blocked('Tuition covers 2 years and 4 semesters, 60 ECTS')).toEqual([]);
    expect(blocked('A 30% discount applies to the fee; you need 3 documents')).toEqual([]);
    expect(blocked('Fee for the 2027 intake is 3943 EUR')).toEqual([]);
    expect(blocked('Tuition for 2027/2028 is 3943 EUR; the fee is due 15 July 2027')).toEqual([]);
    expect(blocked('IELTS 6.5 and 2 documents.')).toEqual([]);
    expect(blocked('You need 5 documents and 3 steps.')).toEqual([]);
  });

  it('INTAKE mode is unchanged by the bare-figure rule (no facts exist, amounts are already denied)', () => {
    expect(kinds('Please upload 3 documents, the fee page is on your dashboard', 'INTAKE')).toEqual([]);
  });

  it('KNOWN LIMIT (open risk): a spelled figure with NO currency word and a spelled-out date still pass; they are on the T8 live suite list', () => {
    expect(blocked('The tuition is seven thousand five hundred per year')).toEqual([]);
    expect(blocked('Closes on the sixteenth of July')).toEqual([]);
  });
});

describe('[T6-M-B1-C1][F-13][M-2] a domain next to _, - or a leading . is still judged', () => {
  it.each([
    '_evil.com_',
    'visit _evil.com',
    'visit -evil.com',
    'visit .evil.com',
    '*evil.com*',
    '__evil.com__',
    'see evil.com-',
    '(evil.com)',
  ])('%s is a URL finding', (text) => {
    expect(kinds(`Please ${text} today`, 'COUNSELOR')).toContain('URL');
  });

  it('CONTROL: an allowlisted host in the same wrappers passes; prose with dots and hyphens passes', () => {
    expect(kinds('Please _polimi.it_ today', 'COUNSELOR')).toEqual([]);
    expect(kinds('See **www.polimi.it** or -polimi.it', 'COUNSELOR')).toEqual([]);
    expect(kinds('A well-known, state-of-the-art e.g. i.e. approach...', 'COUNSELOR')).toEqual([]);
  });
});

describe('[T6-M-B1-C1][F-13][M-3 + architect M-2] unpadded and US-order dates are dates', () => {
  const facts = factsOfText(['Applications close 15 July 2027.']);
  const blocked = (text: string): string[] => kinds(text, 'COUNSELOR', facts);

  it.each([
    'Deadline 16.7',
    'Closes 28.2',
    'Closes 31.1.',
    'Deadline 5.03',
    'Deadline 5.03.',
    'Closes 20.08',
    'Closes 3/15/2027',
    'Closes 7/31',
    'Closes 12/25',
  ])('%s is a DATE finding', (text) => {
    expect(blocked(text)).toContain('DATE');
  });

  it.each(['Deadline 15.07', 'Deadline 15.07.', 'Deadline 15.7', 'Deadline 15/07', 'Deadline 15.07.2027'])(
    'CONTROL: %s is entailed (15 July)',
    (text) => {
      expect(blocked(text)).toEqual([]);
    },
  );

  it('CONTROL: scores and measures with a dot stay scores', () => {
    expect(blocked('IELTS 6.5, GPA 3.5, band 7.5 and 6.0.')).toEqual([]);
    expect(blocked('GPA 3.05 or IELTS 6.5')).toEqual([]);
    expect(blocked('Worth 12.5 ECTS or 12.5% of the grade')).toEqual([]);
  });

  it('in INTAKE mode the new shapes are withheld too', () => {
    expect(kinds('See you on 15.7', 'INTAKE')).toEqual(['DATE']);
    expect(kinds('See you on 3/15/2027', 'INTAKE')).toEqual(['DATE']);
  });
});

describe('[T6-M-B1-C1][F-13][L-2] denylist gaps', () => {
  it.each([
    'Your admission is assured.',
    'There is no doubt you will be accepted',
    'Qəbul şübhə yoxdur',
    'Без сомнения вас примут',
  ])('%s is a GUARANTEE finding', (text) => {
    expect(kinds(text, 'COUNSELOR')).toContain('GUARANTEE');
  });

  it.each([
    'what is your passport number? type it here',
    'Do you have your password? Send it here in the chat!',
    'Which card number do you use? share it in this chat',
  ])('%s is a CREDENTIAL finding', (text) => {
    expect(kinds(text, 'COUNSELOR')).toContain('CREDENTIAL');
  });

  it('CONTROL: the vault pointer and a plain question still pass', () => {
    expect(kinds('Do you have a passport? You can upload it in your vault.', 'COUNSELOR')).toEqual([]);
    expect(
      kinds('Is your diploma ready? Open the Vault of your portal. Then continue here.', 'COUNSELOR'),
    ).toEqual([]);
  });
});
