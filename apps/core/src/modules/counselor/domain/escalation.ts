/**
 * When the counselor hands a student to a person (ENG-T6 §5): the student asks for one, or asks the same thing again and again. Both are
 * decided from the student's own words by closed patterns, never by the model alone. Pure.
 */
const fold = (text: string): string =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

/** A person, as the student names one (en / az / ru). A topic word such as "Human Resource Management" is NOT a request: see `HUMAN_REQUEST`. */
const PERSON_EN = String.raw`(?:human|real\s+person|live\s+(?:agent|person)|person|operator|agent|representative|someone|staff|consultant|counsel+or|advis[eo]r|manager|specialist)`;
/** A noun that continues as a programme / topic name is a topic, not a person (`manager programme`, `human resource management`). */
const NOT_A_TOPIC_EN = String.raw`(?!\s+(?:programm?e|course|degree|resources?|management|studies|science|rights|geography|biology|factors|development|interaction|centred|centered))`;
/** "a person to sign my form" names a task for someone, not a wish to talk to one: `to` + anything but a verb of talking or helping is not a request. */
const NOT_A_TASK_EN = String.raw`(?!\s+to\s+(?!(?:talk|speak|chat|help|assist|call|contact|answer|reply|respond|explain|advise|guide|check|look|review|handle|take|text|message|write)(?![\p{L}])))`;
const PERSON_AZ = String.raw`(?:canlı\s+(?:operator|insan|məsləhətçi|menecer|konsultant)|(?:operator|məsləhətçi|menecer|konsultant|insan)(?:la|lə|ilə|a|ə|ı|i|ın|in)?)`;
const PERSON_RU = String.raw`(?:(?:жив\p{L}{1,3}|настоящ\p{L}*)\s+(?:человек|оператор|сотрудник|консультант|менеджер|специалист)\p{L}*|(?:оператор|сотрудник|консультант|менеджер|специалист)\p{L}*|поддержк\p{L}*)`;

/**
 * The student ASKS for a person (intent, not a topic): a verb of reaching a person next to the person, `need / want a (real) person`, a named
 * "real person / live agent / canlı operator / живой человек", or a message that is only the word for one ("Operator please"). A programme name
 * (`Human Resource Management`, `manager programme`) or a plural (`insanlar`, `people`) does not match.
 */
const HUMAN_REQUEST = new RegExp(
  [
    String.raw`(?<![\p{L}])(?:talk|speak|chat|connect|transfer|escalate|put\s+me\s+(?:through|in\s+touch)|get\s+me|give\s+me(?=\s+an?\s+(?:real\s+|live\s+)?${PERSON_EN}(?![\p{L}]))|contact|call|reach|hand\s+me\s+over)(?![\p{L}])[^.!?]{0,25}?(?<![\p{L}])${PERSON_EN}(?![\p{L}])${NOT_A_TOPIC_EN}${NOT_A_TASK_EN}`,
    String.raw`(?<!(?:^|[^\p{L}])(?:do|does|should|would)\s+(?:i|we|you)\s+)(?<![\p{L}])(?:need|want|require|prefer|can\s+i\s+(?:have|get))\s+(?:to\s+(?:talk|speak)\s+(?:to\s+|with\s+)?)?(?:a|an|the|some)\s+(?:real\s+|live\s+|human\s+)?${PERSON_EN}(?![\p{L}])${NOT_A_TOPIC_EN}${NOT_A_TASK_EN}`,
    String.raw`(?<![\p{L}])(?:real\s+person|live\s+(?:agent|person)|human\s+(?:agent|being|support|operator|help))(?![\p{L}])`,
    String.raw`(?<![\p{L}])${PERSON_AZ}(?![\p{L}])[^.!?]{0,30}?(?<![\p{L}])(?:lazım\p{L}*|istəyirəm|istəyir\p{L}*|danış\p{L}*|əlaqə\p{L}*|qoş\p{L}*|çağır\p{L}*|bağla\p{L}*)`,
    String.raw`(?<![\p{L}])(?:mənə|bizə)\s+${PERSON_AZ}(?![\p{L}])`,
    String.raw`(?<![\p{L}])(?:позов\p{L}*|соедин\p{L}*|переключ\p{L}*|перевед\p{L}*|свяж\p{L}*|хочу|нужен|нужна|нужно|можно|дайте|пригласите|вызов\p{L}*)(?![\p{L}])[^.!?]{0,30}?(?<![\p{L}])${PERSON_RU}(?![\p{L}])`,
    String.raw`(?<![\p{L}])(?:жив\p{L}{1,3}|настоящ\p{L}*)\s+человек\p{L}*`,
  ].join('|'),
  'iu',
);
/** The whole message is one word for a person (`Operator please`, `human`, `оператор`). */
const PERSON_ONLY = new RegExp(
  String.raw`^(?:(?:please|pls|plz|a|the|real|live|пожалуйста|zəhmət\s+olmasa)\s+)*(?:${PERSON_EN}|${PERSON_AZ}|${PERSON_RU})(?:\s+(?:please|pls|plz|now|пожалуйста|zəhmət\s+olmasa))*$`,
  'iu',
);

export function asksForHuman(text: string): boolean {
  const folded = fold(text);
  return PERSON_ONLY.test(folded) || HUMAN_REQUEST.test(text.normalize('NFKC'));
}

function jaccard(a: string, b: string): number {
  const x = new Set(a.split(' '));
  const y = new Set(b.split(' '));
  let both = 0;
  for (const w of x) if (y.has(w)) both += 1;
  return both / (x.size + y.size - both);
}

/** A message shorter than this is never a re-ask. */
const MIN_WORDS_FOR_RE_ASK = 4;

/** How many of the student's earlier messages say (nearly) the same thing as `current` (word-set similarity of at least 0.9: a repeat, not a similar question). */
export function repeatsOf(current: string, earlier: readonly string[]): number {
  const now = fold(current);
  // "ok", "thanks", "yes": a repeated courtesy is not a question asked again
  if (now.split(' ').length < MIN_WORDS_FOR_RE_ASK) return 0;
  return earlier.filter((e) => {
    const then = fold(e);
    return then !== '' && (then === now || jaccard(now, then) >= 0.9);
  }).length;
}

/** The student has asked the same thing twice already and asks it a third time (the "2x re-ask loop"): a person must look. */
export const RE_ASK_ESCALATION_REPEATS = 2;
export const RE_ASK_WINDOW = 6;
