import { ConverseCommand } from "@aws-sdk/client-bedrock-runtime";
import Anthropic from "@anthropic-ai/sdk";
import { BedrockRuntimeClient } from "@aws-sdk/client-bedrock-runtime";
import { getGlobalSettingsAction } from "@/actions/settingsAction";
import { type AiCallOptions, type ClaudeRequest, claudeWithWebSearch, converseWithWebSearch, isWebSearchEnabled } from "@/lib/services/ai/webSearch";

const CLAUDE_MIN_OUTPUT_TOKENS = 32000;

export class AiService {
  private anthropicClient: Anthropic;
  private bedrockClient: BedrockRuntimeClient;

  constructor() {
    this.anthropicClient = new Anthropic({
      apiKey: process.env.CLAUDE_API_KEY
    });

    this.bedrockClient = new BedrockRuntimeClient({
      region: process.env.AWS_REGION || "us-east-1",
      credentials: {
        accessKeyId: process.env.AWS_ACCESS_KEY_ID || "",
        secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY || "",
      }
    });
  }

  async call(prompt: string, maxTokens = 64000, options?: AiCallOptions) {
    try {
      // 1. Fetch active model preference from Supabase DB
      let aiModelPreference = "claude";
      try {
        const dbRes = await getGlobalSettingsAction();
        if (dbRes.success && dbRes.settings?.aiModel) {
          aiModelPreference = dbRes.settings.aiModel;
        }
      } catch (e) {
        // Silent fallback
      }

      // 2. Dispatch to the selected AI provider
      if (aiModelPreference === "kimi2.5" || aiModelPreference === "kimi") {
        const bedrockModelId = process.env.BEDROCK_MODEL_ID || "moonshotai.kimi-k2.5";
        const bedrockResponse = await this.callBedrock(prompt, bedrockModelId, options);
        if (bedrockResponse) {
          return bedrockResponse;
        }
      }
      return await this.callClaude(prompt, maxTokens, options);
    } catch (error) {
      console.error("AI Service Error:", error);
      throw error;
    }
  }

  private async callBedrock(prompt: string, modelId: string, options?: AiCallOptions) {
    let response;
    try {
      if (isWebSearchEnabled(options)) {
        response = await converseWithWebSearch(this.bedrockClient, modelId, prompt);
      } else {
        const command = new ConverseCommand({
          modelId,
          messages: [
            {
              role: "user",
              content: [{ text: prompt }],
            },
          ],
          ...(options?.temperature !== undefined ? { inferenceConfig: { temperature: options.temperature } } : {}),
        });

        response = await this.bedrockClient.send(command);
      }
    } catch (err: unknown) {
      console.error(`Bedrock Error for modelId "${modelId}":`, err instanceof Error ? err.message : err);
      return null;
    }
    // Incomplete output must not be accepted or silently retried on another model.
    if (response.stopReason === 'max_tokens' || response.stopReason === 'model_context_window_exceeded') {
      throw new Error('Kimi/Bedrock reached its token limit before finishing. The incomplete response was not accepted.');
    }
    if (response.stopReason !== 'end_turn' && response.stopReason !== 'stop_sequence') {
      throw new Error(`Bedrock did not return a completed text response (${response.stopReason || 'unknown stop reason'}).`);
    }
    const text = (response.output?.message?.content || []).map(block => block.text || '').join('');
    if (!text.trim()) throw new Error('Bedrock returned no text. Please retry generation.');
    return { text };
  }

  private async callClaude(prompt: string, maxTokens: number, options?: AiCallOptions) {
    // Thinking is always on for this model and counts toward max_tokens, so small per-task budgets
    // get a floor. options.temperature is not sent: the model rejects sampling parameters.
    const request: ClaudeRequest = {
      model: "claude-opus-5-6",
      max_tokens: Math.max(maxTokens, CLAUDE_MIN_OUTPUT_TOKENS),
      output_config: { effort: "medium" },
      // If a safety check declines the request, the API retries it on another Claude model.
      betas: ["server-side-fallback-2026-07-01"],
      fallbacks: "default",
      messages: [{ role: "user", content: prompt }],
    };
    // Large output budgets require streaming in the Anthropic SDK. Collect
    // the completed message here to preserve the existing { text } contract.
    const response = isWebSearchEnabled(options)
      ? await claudeWithWebSearch(this.anthropicClient, request)
      : await this.anthropicClient.beta.messages.stream(request).finalMessage();

    if (response.stop_reason === "refusal") {
      throw new Error("Claude's safety check declined this request, so nothing was generated. Try rewording the content.");
    }

    if (response.stop_reason === "max_tokens") {
      throw new Error("AI generation reached its output limit before finishing. The incomplete response was not accepted. Try generating the content in smaller sections.");
    }

    const text = response.content
      .filter((block) => block.type === "text")
      .map((block) => block.text)
      .join("");

    if (!text.trim()) {
      throw new Error("Claude returned no text. Please retry generation.");
    }

    return {
      text,
    };
  }
}

export const aiService = new AiService();
