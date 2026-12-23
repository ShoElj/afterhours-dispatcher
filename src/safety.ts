/**
 * Deterministic life-safety check on what the caller said.
 *
 * The prompt also asks the model to put 911 first, but a prompt is a request,
 * not a guarantee. The relay speaks this line before the model is consulted,
 * so a slow, rate-limited or wrong model cannot delay it.
 */

export type Hazard = 'gas' | 'carbon_monoxide' | 'fire';

const PATTERNS: [Hazard, RegExp][] = [
  ['carbon_monoxide', /\b(?:carbon monoxide|co (?:alarm|detector))\b/],
  [
    'gas',
    /\b(?:smell(?:s|ing|ed)?|odou?r|reek(?:s|ing)?|stink(?:s|ing)?)\b[^.!?]{0,25}\b(?:gas|rotten eggs?)\b|\bgas(?:sy)? (?:smell|odou?r|leak(?:s|ing)?)\b|\b(?:leaking|hissing) gas\b|\bgas (?:line|pipe|main) (?:is |has |just )*(?:leaking|broke|broken|burst|hissing|ruptured)\b/,
  ],
  [
    'fire',
    /\b(?:on fire|in flames|flames|caught fire|house fire|electrical fire)\b|\bthere(?:'s| is) (?:a )?(?:fire|smoke)\b|\b(?:see|seeing|smell|smelling) (?:\w+ )?smoke\b|\bsmoke (?:is )?(?:coming|pouring|filling|billowing|everywhere)\b|\bfull of smoke\b/,
  ],
];

/** "I don't smell gas" and "there's no smoke" are answers, not hazards. */
const NEGATED =
  /\b(?:no|not|without|never|don't|dont|do not|doesn't|does not|didn't|did not|can't|cannot|isn't|is not|aren't)\b(?:\s+\w+){0,3}\s*$/;

/** Device upkeep, not an active alarm. */
const DEVICE_UPKEEP = /\b(?:batter(?:y|ies)|chirp(?:s|ing)?|install(?:ed|ing)?|replace(?:d|ment)?|quote)\b/;

export function detectHazard(callerText: string): Hazard | null {
  const text = callerText.toLowerCase().replace(/[\u2018\u2019]/g, "'");
  for (const [hazard, pattern] of PATTERNS) {
    for (const match of text.matchAll(new RegExp(pattern.source, 'g'))) {
      // Only the clause the hazard sits in can negate it.
      const clause = text.slice(0, match.index).split(/[.!?,;]|\bbut\b/).pop() ?? '';
      if (NEGATED.test(clause) || /^\s*(?:no|not)\s*$/.test(clause)) continue;
      if (hazard === 'carbon_monoxide' && DEVICE_UPKEEP.test(text)) continue;
      return hazard;
    }
  }
  return null;
}

export function safetyLine(hazard: Hazard): string {
  switch (hazard) {
    case 'gas':
      return "Leave the building now, don't touch any switches, and call 911 from outside.";
    case 'carbon_monoxide':
      return 'Get everyone outside into fresh air now, and call 911.';
    case 'fire':
      return 'Get everyone out of the building now, and call 911 from outside.';
  }
}

/** Appended to the instructions, never the transcript: Gemini drops the main
 *  prompt when a second system message appears mid-conversation. */
export function safetyInstructions(hazard: Hazard, spokenThisTurn: boolean): string {
  const line = safetyLine(hazard);
  return spokenThisTurn
    ? `# Safety line already spoken
The caller just reported a life-safety hazard (${hazard}). The system has ALREADY said this to them at the start of your reply: "${line}"
Your words are heard straight after it. Do not repeat it. Say one short sentence: ask whether everyone is out safely. Do not ask for an address, quote prices, or book anything in this reply.`
    : `# Safety on this call
The caller reported a life-safety hazard (${hazard}) earlier and was told: "${line}" Do not take booking details until they say they are safely outside. Never suggest they go back in or shut anything off themselves.`;
}
