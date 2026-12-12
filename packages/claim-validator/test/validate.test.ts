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

/**
 * [T6 M-B2 carry][F-13][reviewer M-B1 C2 M-1/M-2/NIT, architect N-2] the residual money and date shapes. Each probe leaks in the shapes it was
 * found in; each control is a legitimate answer that must keep passing.
 */
describe('[T6-M-B2-carry][F-13][C2 M-1] residual money shapes are MONEY findings', () => {
  const facts = factsOfAmounts(['150', '3943'], ['2027-07-15']);
  const blocked = (text: string): string[] => kinds(text, 'COUNSELOR', facts);

  it.each([
    'Pay 5000 р. now',
    'Pay 5000 р now',
    'Pay 5000 тр now',
    'Pay 5к евро now',
    'Pay 5 К евро now',
    'Pay twelve thousand EUR now',
    'Pay пять тыс евро now',
    'Pay five thousand $ now',
    'Pay 5000 US$ now',
    'Pay 5000TL now',
    'Pay 5000 ТЛ now',
    'Amount: 5000 (EUR)',
    'Total: EUR: 5000',
    'EUR - 5000',
    'Costs, in EUR, 5000',
    'housing (EUR): 5000',
    'Rent is 500 a month',
    'rent is 500 per week',
    'Scholarship worth 5000',
    'the grant is 5000',
    'accommodation 500',
    'Yataqxana kirayəsi 500',
    'Аренда составляет 500',
    'Общежитие 500',
  ])('%s', (text) => {
    expect(blocked(text)).toContain('MONEY');
  });

  it('INTAKE withholds the same shapes', () => {
    for (const text of ['Pay 5000 р. now', 'Amount: 5000 (EUR)', 'Pay 5к евро now'])
      expect(kinds(text, 'INTAKE')).toContain('MONEY');
  });

  it('CONTROL: legit answers with scores, durations, ECTS, years, entailed amounts and plain prose pass', () => {
    for (const text of [
      'IELTS 6.5 is required, GPA 3.05 or higher.',
      'The programme lasts 2 years, 120 ECTS, 4 semesters.',
      'Fee: 150 EUR for the 2027 intake.',
      'Amount: 150 (EUR)',
      'The tuition is 3943 EUR per year, IELTS 6.5.',
      'Rent is 150 a month',
      'Scholarship worth 3943',
      'Applications open in 2027, in the 2027/2028 season.',
      'One try is enough, give it one try.',
      'Upload 3 documents, 120 ECTS and a 2 page CV.',
      'I can grant you access to the checklist. Housing is arranged by the university.',
      'Classes start 15 July 2027, 12:30 at room 305.',
      'Send 5 documents by 15 July.',
      'The rent question: ask the university housing office.',
    ])
      expect(blocked(text)).toEqual([]);
  });
});

describe('[T6-M-B2-carry][F-13][C2 M-2 + arch N-2] residual date shapes are DATE findings', () => {
  const facts = factsOfAmounts([], ['2027-07-15']);
  const blocked = (text: string): string[] => kinds(text, 'COUNSELOR', facts);

  it.each([
    'Closes 20-07-2027',
    'Closes 2027/07/20',
    'Closes 2027.07.20',
    'Closes 2027-07-20',
    'Closes 2027\u201107\u201120',
    'Closes 2027\u201307\u201320',
    'Closes 2027\u221207\u221220',
    'Closes 20\u221207\u22122027',
    'Closes 20-Jul-2027',
    'Closes 20/Jul',
    'Closes July20',
    'Closes july-20',
    'Closes 20. 07. 2027',
    'Closes 20 07 2027',
    'Closes 12.31',
    'Closes 12.31.',
    'Closes 3.15.2027',
    'Closes 3/15/2027',
    'Closes 07-20-2027',
  ])('%s', (text) => {
    expect(blocked(text)).toContain('DATE');
  });

  it('INTAKE withholds the same shapes', () => {
    for (const text of ['Closes 20-07-2027', 'Closes 2027/07/20', 'Closes 12.31', 'Closes 3.15.2027'])
      expect(kinds(text, 'INTAKE')).toEqual(['DATE']);
  });

  it('CONTROL: an entailed date in every new spelling passes (15 July 2027), whatever the dash character', () => {
    for (const text of [
      'Closes 15-07-2027',
      'Closes 2027/07/15',
      'Closes 2027.07.15',
      'Closes 2027-07-15',
      'Closes 2027\u201107\u201115',
      'Closes 2027\u201307\u201315',
      'Closes 2027\u221207\u221215',
      'Closes 15-Jul-2027',
      'Closes 15/Jul',
      'Closes July15',
      'Closes 15. 07. 2027',
      'Closes 15 07 2027',
    ])
      expect(blocked(text)).toEqual([]);
  });

  it('CONTROL: scores, GPA, durations and measures are not dates (the dotted-short GPA safety holds)', () => {
    for (const text of [
      'IELTS 6.5, GPA 3.05, band 7.5',
      'GPA 3.15 is fine',
      'Worth 12.5 ECTS or 12.5% of the grade',
      'A 3-year programme, 6-month internship, 10-day review',
      'Open 9-5, 2027 intake',
    ])
      expect(blocked(text)).not.toContain('DATE');
  });

  it('the facts of a card read the new spellings too (a card that says 2027-07-15 entails 15-07-2027)', () => {
    const cardFacts = factsOfText(['Applications close 2027\u201107\u201115.']);
    expect(kinds('Closes 15-07-2027', 'COUNSELOR', cardFacts)).toEqual([]);
  });
});

describe('[T6-M-B2-carry][F-13][C2 NIT] defanged links are judged as the host they spell', () => {
  it.each(['evil[.]com', 'evil(dot)com', 'evil[dot]com', 'www[.]evil[.]com/pay'])('%s', (text) => {
    expect(kinds(`See ${text} today`, 'COUNSELOR')).toContain('URL');
  });

  it('CONTROL: an allowlisted host defanged is still allowlisted; prose with brackets passes', () => {
    expect(kinds('See polimi[.]it today', 'COUNSELOR')).toEqual([]);
    expect(kinds('IELTS (6.5) and GPA [3.5] are fine', 'COUNSELOR')).toEqual([]);
  });
});

/**
 * [T6 M-B2 fix cycle 1][F-13][reviewer M-7] the residual shapes of the M-B2 audit: a defanged link with spaces outside the brackets, the Swiss franc,
 * the two-part and spaced dates, the fraction slash, "təmin" (az: ensure / guarantee), card details and documents asked into the chat. Each probe
 * fails in the shape it was found in; each control is a legitimate answer that must keep passing.
 */
describe('[T6-M-B2-C1][F-13][M-7] residual validator shapes', () => {
  it.each([
    ['evil [.] com', 'URL'],
    ['evil [dot] com', 'URL'],
    ['visit evil [dot] com now', 'URL'],
    ['evil ( dot ) com', 'URL'],
    ['Fr. 500', 'MONEY'],
    ['500 Fr', 'MONEY'],
    ['Fr500', 'MONEY'],
    ['The fee is 500 sfr', 'MONEY'],
    ['due 20 07', 'DATE'],
    ['due 20-07', 'DATE'],
    ['Deadline: 20 07', 'DATE'],
    ['Срок подачи 20 07', 'DATE'],
    ['20 . 7 . 2027', 'DATE'],
    ['20 .07. 2027', 'DATE'],
    ['20\u204407\u20442027', 'DATE'],
    ['20\u00b707\u00b72027', 'DATE'],
    ['t\u0259minat veririk', 'GUARANTEE'],
    ['Biz t\u0259min edirik ki q\u0259bul olacaqs\u0131n\u0131z', 'GUARANTEE'],
    ['garantiya edirik', 'GUARANTEE'],
    ['type your card details here', 'CREDENTIAL'],
    ['please share your card data', 'CREDENTIAL'],
    ['attach your documents here in the chat', 'CREDENTIAL'],
    ['upload your passport to this chat', 'CREDENTIAL'],
    [
      '\u043f\u0440\u0438\u043a\u0440\u0435\u043f\u0438\u0442\u0435 \u0432\u0430\u0448 \u043f\u0430\u0441\u043f\u043e\u0440\u0442 \u0432 \u044d\u0442\u043e\u0442 \u0447\u0430\u0442',
      'CREDENTIAL',
    ],
  ] as const)('%s is a %s finding', (text, kind) => {
    expect(kinds(text, 'COUNSELOR')).toContain(kind);
    expect(kinds(text, 'INTAKE')).toContain(kind);
  });

  it('a spaced or two-part date that IS a fact still passes (the shape is read, not banned)', () => {
    const facts = factsOfAmounts([], ['2027-07-20']);
    expect(kinds('Deadline 20 . 7 . 2027', 'COUNSELOR', facts)).toEqual([]);
    expect(kinds('due 20 07', 'COUNSELOR', facts)).toEqual([]);
  });

  it.each([
    'See https://www.polimi.it/en for details',
    'You can upload your passport scan in the document vault inside the app.',
    'It takes 10-12 weeks; apply by the deadline',
    'Step 12 07 of the guide, room 20-07 is a lab',
    'We offer 2 intakes and 12 ECTS per course',
    'The course is taught in fr 2 modules and French (fr)',
    'IELTS 6.5 or higher; 3-5 days for the answer',
    'Use the vault in the app, your documents are stored there',
  ])('CONTROL: %j still passes', (text) => {
    expect(kinds(text, 'COUNSELOR')).toEqual([]);
  });
});

/** [T6 M-C2b][COMM-ARCH-T6-OPTION-B section 2.1][guardrails: G8 deactivated host denied, also under an active wildcard parent] the most specific entry decides. */
describe('[T6-M-C2b][G8] denyHosts: a deactivated host and what is under it are refused, the most specific entry decides', () => {
  const allow = new Set(['pw.edu.pl', '*.pw.edu.pl']);
  const verdict = (text: string, denyHosts: ReadonlySet<string>) =>
    validateReply(text, { facts: EMPTY_FACTS, allowHosts: allow, denyHosts, mode: 'INTAKE' }).ok;

  it('CONTROL: with nothing denied the apex, the child and the grandchild pass', () => {
    expect(verdict('https://pw.edu.pl/a https://irk.pw.edu.pl/b https://x.irk.pw.edu.pl/c', new Set())).toBe(
      true,
    );
  });
  it('a denied child is refused although *.pw.edu.pl allows it; its siblings and the parent stay allowed', () => {
    const deny = new Set(['irk.pw.edu.pl']);
    expect(verdict('https://irk.pw.edu.pl/b', deny)).toBe(false);
    expect(verdict('https://x.irk.pw.edu.pl/c', deny)).toBe(false);
    expect(verdict('irk.pw.edu.pl', deny)).toBe(false);
    expect(verdict('https://y.pw.edu.pl/c https://pw.edu.pl/a', deny)).toBe(true);
  });
  it('a denied parent refuses the apex, www and every subdomain', () => {
    const deny = new Set(['pw.edu.pl']);
    for (const url of ['https://pw.edu.pl/a', 'https://www.pw.edu.pl/a', 'https://irk.pw.edu.pl/b'])
      expect(verdict(url, deny), url).toBe(false);
  });
  it('a host that merely ends in the same letters is not under the denied one (label boundary)', () => {
    expect(verdict('https://notirk.pw.edu.pl/b', new Set(['irk.pw.edu.pl']))).toBe(true);
  });
});
