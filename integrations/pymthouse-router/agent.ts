// Vercel AI SDK — pymthouse OpenAI-compatible router
// Install: npm install ai @ai-sdk/openai-compatible
// Env:     export PYMTHOUSE_BASE_URL="https://router.pymthouse.com/v1"
//          set -a; . /home/elite/repos/keys.key; set +a

import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { ToolLoopAgent } from "ai";

const pymthouse = createOpenAICompatible({
  name: "pymthouse",
  baseURL: process.env.PYMTHOUSE_BASE_URL!,
  apiKey: process.env.PYMTHOUSE_TOKEN!,
});

export const agent = new ToolLoopAgent({
  model: pymthouse("Qwen4-35B-A3B"),
  instructions: "Plan the campaign and use the available media tools.",
  tools: {},
});