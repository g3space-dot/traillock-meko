/**
 * Four specialized cooperating agents operating on a single Meko datapack.
 * Zero paid LLM calls: deterministic operational scorers emulate agent tool loops
 * so every benchmark number, token count, and decision trace is 100% reproducible.
 */

export const AGENT_PROFILES = [
  {
    id: 'login-signal-agent',
    name: 'Login Signal Agent',
    channel: 'login',
    role: 'Edge auth velocity, ASN reputation, impossible travel, credential stuffing, OAuth scope bursts.',
    color: '#1e293b'
  },
  {
    id: 'device-risk-agent',
    name: 'Device Risk Agent',
    channel: 'device',
    role: 'WebDriver/headless detection, Android emulators, TLS JA3 drift, shared automation profiles.',
    color: '#475569'
  },
  {
    id: 'support-analyst-agent',
    name: 'Support Analyst Agent',
    channel: 'support',
    role: 'Ticket social-engineering urgency, payout/email reset requests, cloned KYC scripts, VIP travel notes.',
    color: '#334155'
  },
  {
    id: 'governance-hitl-agent',
    name: 'Governance & HITL Agent',
    channel: 'payout',
    role: 'Cross-agent corroboration, memory-poisoning gate, SHA-256 artifact bundles, private→shared promotion.',
    color: '#111317'
  }
];

export function agentForChannel(channel) {
  if (channel === 'login') return 'login-signal-agent';
  if (channel === 'device') return 'device-risk-agent';
  if (channel === 'support') return 'support-analyst-agent';
  return 'governance-hitl-agent';
}

/**
 * Pure single-channel local risk score (what an agent sees BEFORE shared Meko memory).
 */
export function scoreLocalChannel(event, account) {
  const p = event.payload || {};
  const isForeign = event.country !== account.home_country;
  const isNewDevice = event.device_id !== account.primary_device_id;
  const reasons = [];
  let score = 0.05;

  if (event.channel === 'login') {
    if ((p.failed_attempts || 0) >= 6) { score += 0.40; reasons.push(`failed_attempts=${p.failed_attempts}`); }
    if (p.impossible_travel) { score += 0.34; reasons.push('impossible_travel'); }
    if (isForeign && event.asn !== account.home_asn) { score += 0.22; reasons.push(`new_asn=${event.asn}`); }
    if (p.hotel_wifi) { score += 0.18; reasons.push('hotel_wifi_egress'); }
    if (p.mfa_passed) { score -= 0.06; reasons.push('mfa_passed'); }
    if (p.asn_risk) { score = Math.max(score, p.asn_risk * 0.72); }
  } else if (event.channel === 'device') {
    if (p.webdriver) { score += 0.42; reasons.push('webdriver_flag'); }
    if (p.emulator) { score += 0.44; reasons.push('android_emulator'); }
    if (p.ctap_anomaly) { score += 0.28; reasons.push('ctap2_pin_bypass'); }
    if ((p.fp_drift || 0) >= 0.55) { score += 0.22; reasons.push(`fp_drift=${p.fp_drift}`); }
    if (p.browser_auto_update) { score += 0.26; reasons.push('ua_version_jump'); }
    if (p.managed_laptop) { score -= 0.05; reasons.push('managed_laptop'); }
  } else if (event.channel === 'support') {
    if ((p.urgency_score || 0) >= 0.70) { score += 0.30; reasons.push(`urgency=${p.urgency_score}`); }
    if (p.payout_change_request) { score += 0.26; reasons.push('payout_change_request'); }
    if (p.cloned_script) { score += 0.24; reasons.push('cloned_kyc_script'); }
    if (p.travel_note && !p.payout_change_request) { score -= 0.18; reasons.push('vip_travel_note'); }
  } else if (event.channel === 'payout') {
    if (p.new_beneficiary) { score += 0.36; reasons.push('new_beneficiary'); }
    if ((p.velocity_ratio || 1) >= 2.0) { score += 0.28; reasons.push(`velocity=${p.velocity_ratio}x`); }
    if ((p.amount_usd || 0) >= 1200) { score += 0.16; reasons.push(`amount=$${p.amount_usd}`); }
    if (p.shared_household_ip && !p.new_beneficiary) { score -= 0.16; reasons.push('household_ip_existing_ben'); }
  }

  return {
    score: Number(Math.max(0, Math.min(0.99, score)).toFixed(4)),
    isNewDevice,
    isForeign,
    reasons
  };
}

/**
 * Assess memory-poisoning risk before queueing a pattern for private->shared promotion.
 */
export function assessPoisoningRisk({ localScore, corroboratingAgents, isBenignLookalikeSignal }) {
  let risk = 0.58;
  if (corroboratingAgents.length >= 2) risk -= 0.24;
  if (corroboratingAgents.length >= 3) risk -= 0.16;
  if (localScore >= 0.72) risk -= 0.12;
  if (isBenignLookalikeSignal) risk += 0.32;
  return Number(Math.max(0.05, Math.min(0.95, risk)).toFixed(3));
}

export function extractSignatureFromEvent(event) {
  const fpRoot = String(event.fingerprint_hash || '').replace(/_\d+$/, '');
  return `${event.asn}|${fpRoot}`;
}

export function decisionFromScore(score, channel) {
  if (score >= 0.80) return channel === 'payout' ? 'freeze_review' : 'hold_payout';
  if (score >= 0.58) return channel === 'payout' ? 'hold_payout' : 'step_up';
  if (score >= 0.42) return 'step_up';
  return 'allow';
}

export function isBlockingDecision(decision) {
  return decision === 'hold_payout' || decision === 'freeze_review';
}

export function isActionableDecision(decision) {
  return decision === 'step_up' || decision === 'hold_payout' || decision === 'freeze_review';
}
