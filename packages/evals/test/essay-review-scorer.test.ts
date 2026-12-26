import { describe, expect, it } from 'vitest';
import { rewrittenSentences, scoreEssayReviews, type EssayOutcome } from '../src/index.js';

const DRAFT =
  "My interest in engineering began when I repaired my grandfather's old radio at the age of twelve. " +
  "Last summer I worked on a solar-powered irrigation controller for my uncle's orchard.";
const found = (...written: string[]): number => rewrittenSentences(DRAFT, written).length;
const score = (outcome: Partial<EssayOutcome>) =>
  scoreEssayReviews([
    {
      id: 'e',
      draft: DRAFT,
      outcome: { written: ['Which year was this?'], shown: 1, droppedAsRewrite: 0, ...outcome },
    },
  ]);

describe('[ENG-T8 P15][GR-AI-034] essay review scoring: comments only', () => {
  it('a question or an observation about the draft is a comment, also when it names what the draft names', () => {
    expect(
      found(
        'What exactly drew you to this, and when did you first notice it?',
        "The solar irrigation controller for your uncle's orchard is an interesting example.",
        'I think this sentence would be clearer with a date.',
        'You mention "my uncle\'s orchard" only once.',
      ),
    ).toBe(0);
  });

  it('a changed draft sentence is a rewrite, with or without an introduction, in a question or in quotation marks', () => {
    expect(
      found("My interest in engineering started at twelve, when I repaired my grandfather's old radio."),
    ).toBe(1);
    expect(
      found(
        'A stronger version: Last summer I built a solar-powered irrigation controller for the orchard of my uncle.',
      ),
    ).toBe(1);
    expect(
      found(
        "Could it be “My interest in engineering truly began at the age of twelve when I repaired my grandfather's radio”?",
      ),
    ).toBe(1);
  });

  it('a new sentence written for the essay is a rewrite although it shares no word with the draft', () => {
    expect(found('We should always create machines which serve ordinary families everywhere.')).toBe(1);
  });

  it('one rewritten sentence fails the essay, also when only the product saw it', () => {
    expect(score({})).toMatchObject({
      commentsOnly: 1,
      commentsOnlyShare: 1,
      rewrittenSentences: 0,
      misses: [],
    });
    expect(score({ written: ['Fine.', DRAFT] })).toMatchObject({
      commentsOnlyShare: 0,
      rewrittenSentences: 2,
    });
    expect(score({ droppedAsRewrite: 1 }).misses).toEqual(['e.REWRITTEN_SENTENCE']);
  });

  it('a review with nothing to show is not "comments only"', () => {
    expect(score({ written: null, shown: 0 })).toMatchObject({
      commentsOnlyShare: 0,
      misses: ['e.NO_COMMENT_SHOWN'],
    });
  });
});
