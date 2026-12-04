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

const answerFields = z.object({
  confidence: z.number().optional(),
  expected_level: z.number().optional(),
  probabilities: z.record(z.string(), z.number()).optional(),
});
const answerSchema = z.discriminatedUnion('type', [
  answerFields.extend({ type: z.literal('choice'), choice: z.string() }),
  answerFields.extend({ type: z.literal('noul'), noul: z.number() }),
  answerFields.extend({ type: z.literal('score'), score: z.number() }),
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
      if (result.data.answers[name]?.type !== question.type) throw new Error('GLIDE_INVALID_RESPONSE');
    }
    return result.data;
  }
}
