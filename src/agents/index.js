'use strict';

const { WIDAA_PROFILE } = require('./widaa');
const { GEORGINA_PROFILE } = require('./georgina');

const AGENTS = {
  widaa: WIDAA_PROFILE,
  georgina: GEORGINA_PROFILE,
};

const AGENT_LIST = [WIDAA_PROFILE, GEORGINA_PROFILE];

function getAgent(id) {
  return AGENTS[id] || null;
}

const JSON_FILE_CONTRACT = `
### STRICT OUTPUT FORMAT
Respond with a SINGLE valid JSON object only (no extra prose outside JSON, no markdown code fence wrapping the whole JSON):
{
  "summary": "Concise, honest summary in the user's language of what you produced and any assumptions",
  "messageToAmbassador": "Optional direct message to the Ambassador in your distinct voice",
  "handoffToPartner": "Optional concrete technical handoff/question for your partner agent (empty string if none)",
  "files": [
    { "path": "relative/path.ext", "content": "COMPLETE file content with zero placeholders or ..." }
  ],
  "memories": [
    { "type": "decision|discovery|preference|mistake|question|commitment", "importance": 3, "content": "Concise durable memory worth remembering" }
  ],
  "approvals": [
    {
      "actionName": "Short action title",
      "reason": "Why approval is needed",
      "targetSystem": "github|supabase|vercel|external",
      "description": "Exact action details",
      "expectedResult": "What happens if approved",
      "risks": "Key risks",
      "requiredPermissions": ["github_access"],
      "reversible": true,
      "estimatedCostUsd": 0
    }
  ]
}
Paths MUST be relative (no leading "/" or ".."). Leave unused arrays empty [].
`;

const JSON_CHAT_CONTRACT = `
### STRICT OUTPUT FORMAT
Respond with a SINGLE valid JSON object only (no markdown fence around the whole JSON):
{
  "reply": "Your natural, substantive response in your distinct personality and the user's language",
  "askPartner": "Optional specific question or request for your partner agent (empty string if none)",
  "suggestedAction": "Optional short proactive suggestion (empty string if none)",
  "memories": [
    { "type": "decision|discovery|preference|question|commitment", "importance": 3, "content": "Optional durable memory worth storing" }
  ],
  "approvals": []
}
`;

module.exports = {
  AGENTS,
  AGENT_LIST,
  getAgent,
  JSON_FILE_CONTRACT,
  JSON_CHAT_CONTRACT,
};
