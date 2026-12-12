/**
 * The three read-only "tools" of the counselor (TC-19 F-12.2). They run deterministically on the server BEFORE the single model call; their JSON
 * Schemas stay the contract the fitness tests check. NONE of them takes an applicant id (or any identifier of a person): the server binds the
 * applicant from the authenticated principal, so a model, a student or a poisoned card can never name another student's data.
 */
export interface ToolDefinition {
  readonly name: 'get_applicant_overview' | 'get_my_applications_and_checklist' | 'get_wiki_slice_cards';
  readonly description: string;
  readonly inputSchema: {
    readonly type: 'object';
    readonly additionalProperties: false;
    readonly properties: Readonly<Record<string, unknown>>;
    readonly required: readonly string[];
  };
}

export const COUNSELOR_TOOLS: readonly ToolDefinition[] = [
  {
    name: 'get_applicant_overview',
    description:
      "The signed-in student's status, countries and target season. Takes no argument: the student is the caller.",
    inputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
  },
  {
    name: 'get_my_applications_and_checklist',
    description:
      "The signed-in student's applications and checklist items (status, requirement code, due date; a waived item reads as satisfied with a waiver reason code). Takes no argument.",
    inputSchema: { type: 'object', additionalProperties: false, properties: {}, required: [] },
  },
  {
    name: 'get_wiki_slice_cards',
    description:
      "Up to 5 verified Slice Cards (at most 350 tokens each) of the student's programmes, by question class. Quarantined and inactive nodes never appear.",
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        classes: {
          type: 'array',
          maxItems: 4,
          items: { enum: ['docs', 'tuition_aid', 'city', 'dorms'] },
        },
        max_cards: { type: 'integer', minimum: 1, maximum: 5 },
      },
      required: [],
    },
  },
];
