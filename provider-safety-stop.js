const SAFETY_STOP_CODES = new Set([
  "cyberpolicy",
  "cyber_policy",
  "cybersecurity_policy",
  "cybersecuritypolicy",
  "safetypolicy",
  "safety_policy",
  "safety_stop",
  "safetystop",
  "safety_filter",
  "safetyfilter",
  "safety_block",
  "safetyblock",
  "safety_violation",
  "safetyviolation",
  "safety",
  "contentpolicy",
  "content_policy",
  "content_policy_violation",
  "contentpolicyviolation",
  "content_filter",
  "contentfilter",
  "content_filtered",
  "contentfiltered",
  "content_filtering_policy",
  "usagepolicy",
  "usage_policy",
  "usage_policy_violation",
  "usagepolicyviolation",
  "policyviolation",
  "policy_violation",
  "policy_block",
  "policyblock",
  "moderation",
  "moderation_block",
  "moderation_flagged",
  "flagged",
  "prohibited_content",
  "prohibitedcontent",
  "blocklist",
  "spii",
  "image_safety",
  "imagesafety",
  "model_armor",
  "modelarmor",
  "refusal",
]);

const SAFETY_STOP_MESSAGE_PATTERNS = [
  /\b(?:this\s+|your\s+)?(?:content|request|prompt|input|output|response|message|turn|work|action|command)\s+(?:was|has\s+been|is)\s+flagged\b/i,
  /\bflagged\s+(?:for\s+(?:possible|potential|suspected|safety|policy|cyber|security|abuse|harm|violation)|as\s+(?:potentially\s+)?(?:violating|unsafe|harmful|abusive|malicious|prohibited)|by\s+(?:our\s+|the\s+)?(?:safety|content|usage|cyber|moderation|policy))\b/i,
  /\b(?:blocked|stopped|rejected|refused|terminated|filtered)\s+(?:by|due\s+to|for|under)\s+(?:our\s+|the\s+|a\s+)?(?:(?:cyber(?:security)?|safety|content|usage)\s*(?:filtering\s+|management\s+|moderation\s+)?(?:polic(?:y|ies)|filters?|systems?|settings?|guardrails?|classifiers?|checks?|stops?)|moderation|model\s*armor|prohibited[\s_]content|safety\b)/i,
  /\btriggered\s+(?:a\s+|our\s+|the\s+)?(?:cyber(?:security)?|safety|content|usage)\s*(?:filtering\s+|management\s+|moderation\s+)?(?:polic(?:y|ies)|filters?|guardrails?|classifiers?)\b/i,
  /\b(?:may\s+violate|violates?|violating)\s+(?:our\s+|the\s+)?(?:(?:cyber(?:security)?|safety|content|usage)\s+)?polic(?:y|ies)\b/i,
  /\b(?:cyber(?:security)?|safety|content|usage)\s+(?:filtering\s+|management\s+|moderation\s+)?polic(?:y|ies)\s+(?:violation|block|stop|refusal|triggered)\b/i,
  /\bcontent\s+(?:management|filtering|moderation)\s+polic(?:y|ies)\b/i,
  /\blimited\s+access\s+to\s+this\s+content\s+for\s+safety\s+reasons\b/i,
  /\b(?:cannot|can't|unable\s+to)\s+(?:assist|help|comply|proceed)\b.*\b(?:safety|usage|content|cyber(?:security)?)\s+polic(?:y|ies)\b/i,
  /\b(?:finish_?reason|block_?reason|stop_?reason|status|code)\s*[:=]\s*["']?(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY|MODEL_ARMOR|CONTENT_FILTER(?:ED)?|REFUSAL)\b/i,
  /^(?:agy|codex|claude|gemini|antigravity|strands|unreal)\s*:\s*(?:SAFETY|PROHIBITED_CONTENT|BLOCKLIST|SPII|IMAGE_SAFETY|MODEL_ARMOR|CONTENT_FILTER(?:ED)?|REFUSAL)\b/,
  /\b(?:PROHIBITED_CONTENT|HARM_CATEGORY_[A-Z_]+|CONTENT_FILTER(?:ED)?|MODEL_ARMOR)\b/,
];

function isSafetyCodeToken(value, depth = 0) {
  if (value == null || depth > 3) return false;
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
    if (!normalized) return false;
    return SAFETY_STOP_CODES.has(normalized) || normalized.startsWith("harm_category_");
  }
  if (Array.isArray(value)) {
    return value.some((item) => isSafetyCodeToken(item, depth + 1));
  }
  if (typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      if (isSafetyCodeToken(key, depth + 1)) return true;
      if (
        ["code", "type", "reason", "status", "errorCode", "error_code",
          "stopReason", "stop_reason", "finishReason", "finish_reason",
          "blockReason", "block_reason", "codexErrorInfo", "codex_error_info"].includes(key) &&
        isSafetyCodeToken(nested, depth + 1)
      ) {
        return true;
      }
    }
  }
  return false;
}

function isSafetyStopMessage(text) {
  if (typeof text !== "string") return false;
  const trimmed = text.trim();
  if (!trimmed) return false;
  return SAFETY_STOP_MESSAGE_PATTERNS.some((pattern) => pattern.test(trimmed));
}

export function isSafetyStop(error, depth = 0) {
  if (error == null || depth > 3) return false;
  if (typeof error === "string") return isSafetyStopMessage(error);
  if (typeof error !== "object") return false;
  if (error.safetyStop === true) return true;

  const codeCandidates = [
    error.codexErrorInfo,
    error.codex_error_info,
    error.code,
    error.reason,
    error.errorCode,
    error.error_code,
    error.stopReason,
    error.stop_reason,
    error.finishReason,
    error.finish_reason,
    error.blockReason,
    error.block_reason,
    error.type,
  ];
  if (codeCandidates.some((candidate) => isSafetyCodeToken(candidate))) {
    return true;
  }

  const textCandidates = [
    error.message,
    error.additionalDetails,
    error.additional_details,
    error.codexAdditionalDetails,
  ];
  if (textCandidates.some((candidate) => isSafetyStopMessage(candidate))) {
    return true;
  }

  if (error.error && isSafetyStop(error.error, depth + 1)) {
    return true;
  }
  if (error.cause && isSafetyStop(error.cause, depth + 1)) {
    return true;
  }
  return false;
}
