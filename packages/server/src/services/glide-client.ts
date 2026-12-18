import { z } from 'zod';

export interface GlideQuestion {
  type: 'choice' | 'noul' | 'score';
  instructions: string;
  criteria?: Record<string, string>;
  levels?: string[];
}

export interface GlideRequest {
  model?: string;
  state: unknown;
  questions: Record<string, GlideQuestion>;
}

const probability = z.number().min(0).max(1);
const answerFields = z.object({
  confidence: probability.optional(),
  expected_level: z.number().nonnegative().optional(),
  probabilities: z.record(z.string(), probability).optional(),
});
const answerSchema = z.discriminatedUnion('type', [
  answerFields.extend({ type: z.literal('choice'), choice: z.string() }),
  answerFields.extend({ type: z.literal('noul'), noul: probability }),
  answerFields.extend({ type: z.literal('score'), score: z.number().int().nonnegative() }),
]);
const responseSchema = z.object({
  model: z.string().optional(),
  answers: z.record(z.string(), answerSchema),
  usage: z.record(z.string(), z.unknown()).optional(),
  latency_ms: z.number().optional(),
});
export type GlideAnswer = z.infer<typeof answerSchema>;
export type GlideResponse = z.infer<typeof responseSchema>;

export class GlideClient {
  private readonly baseUrl: string;

  constructor(
    baseUrl: string,
    private readonly apiKey = '',
    private readonly timeoutMs = 30_000,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
  }

  async decide(request: GlideRequest): Promise<GlideResponse> {
    const response = await this.fetchImpl(`${this.baseUrl}/v1/systemone`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
      },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!response.ok) throw new Error(`GLIDE_HTTP_${response.status}`);
    const result = responseSchema.safeParse(await response.json());
    if (!result.success) throw new Error('GLIDE_INVALID_RESPONSE');
    for (const [name, question] of Object.entries(request.questions)) {
      const answer = result.data.answers[name];
      if (answer?.type !== question.type) throw new Error('GLIDE_INVALID_RESPONSE');
      if (answer.type === 'choice' && question.criteria && !Object.hasOwn(question.criteria, answer.choice)) {
        throw new Error('GLIDE_INVALID_RESPONSE');
      }
      if (answer.type === 'score') {
        const levels = question.criteria ? Object.keys(question.criteria).length : question.levels?.length;
        if (levels !== undefined && (answer.score >= levels || (answer.expected_level ?? 0) > levels - 1)) {
          throw new Error('GLIDE_INVALID_RESPONSE');
        }
      }
    }
    return result.data;
  }
}
