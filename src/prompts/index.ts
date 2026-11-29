/**
 * Which prompt templates a request is rendered with, as the string logged with it (EVAL-3).
 * Plain chats stay on `transcript-v1`; conversations with tool calls or results use
 * `transcript-v2`; requests with tools or a JSON answer add `tools-v1`.
 */
import type { CanonicalRequest } from "../canonical.ts";
import { envelopeKind, TOOLS_TEMPLATE_VERSION } from "./tools-v1.ts";
import { TEMPLATE_VERSION } from "./transcript-v1.ts";
import { hasToolHistory, TRANSCRIPT_V2 } from "./transcript-v2.ts";

export function templateVersion(req: CanonicalRequest): string {
  const transcript = hasToolHistory(req.messages) ? TRANSCRIPT_V2 : TEMPLATE_VERSION;
  return envelopeKind(req) ? `${transcript}+${TOOLS_TEMPLATE_VERSION}` : transcript;
}
