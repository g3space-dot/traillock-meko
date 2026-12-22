/**
 * Deterministic synthetic cross-channel ATO dataset generator (1,500 events across 240 accounts).
 * Zero live customer data, zero external calls. Reproducible via Mulberry32 PRNG seed.
 */

export const INITIAL_RUNBOOKS = [
  {
    filename: 'runbook_01_credential_stuffing.md',
    content: `# Runbook: Credential Stuffing & Rotating Datacenter ASNs

Indicator cluster: bursts of failed passwords followed by a valid session from hosting ASNs (AS20473, AS14061, AS16509) paired with automated headless browser flags. Require step-up WebAuthn immediately when velocity exceeds 5 failures in 10 minutes.

Response rule: correlate login ASN with device-risk fingerprint before freezing an account. If a corporate VPN matches the account's primary device_id and MFA passes, classify as benign travel VPN rather than credential stuffing.

Evidence requirement: bundle raw login edge timestamps, ASN history, and matched memory IDs into a SHA-256 JSON artifact before requesting collective promotion.`
  },
  {
    filename: 'runbook_02_sim_swap_recovery.md',
    content: `# Runbook: SIM-Swap SMS Recovery Abuse

Indicator cluster: SMS OTP delivery reset, carrier port-out flag, or new mobile emulator device paired with a support ticket asking to remove MFA or change recovery phone within 6 hours.

Escalation rule: place a 48-hour payout cooldown whenever device-risk detects an emulator or freshly wiped device AND support sees urgency language referencing locked travel funds. Never rely on a single channel signal to permanently freeze merchant payouts.

False-positive guard: legitimate handset upgrades show matching billing ZIP, gradual browsing cadence, and no immediate payout destination edit.`
  },
  {
    filename: 'runbook_03_oauth_consent_abuse.md',
    content: `# Runbook: Malicious OAuth Consent & API Token Drain

Indicator cluster: third-party OAuth grant with payout.write scope initiated from mismatched TLS fingerprint, followed by rapid programmatic balance queries.

Containment rule: revoke OAuth refresh token, hold pending payout, and cross-check conversation history for identical client_id or TLS fingerprint across other accounts in the same datapack.

Audit requirement: log exact OAuth scopes, token creation timestamp, and prior agent decision trace IDs so an analyst can audit the block in under two minutes.`
  },
  {
    filename: 'runbook_04_giftcard_and_mule_payout.md',
    content: `# Runbook: Gift-Card Liquidation & Payout Mule Networks

Indicator cluster: residential proxy switching, reused browser automation profile hash, and rapid conversion of account balance into digital gift cards or newly linked debit rails.

Governance rule: shared browser profiles across unrelated merchant IDs strongly indicate a mule ring once corroborated by at least two channels. Shared household IPs with distinct primary device IDs and normal order cadence remain benign.

Promotion rule: only promote cross-account patterns with 2+ corroborating agents and low poisoning risk (<0.45) to collective knowledge; keep single-account hunches private via keep_as_memory.`
  },
  {
    filename: 'runbook_05_social_engineering_tickets.md',
    content: `# Runbook: Support Desk Social Engineering & Email Reset

Indicator cluster: high-urgency tickets requesting instant payout email swaps, bypassed 2FA verification, or cloned KYC dispute scripts referencing previous agent ticket numbers.

Collaboration rule: support-analyst-agent must query Meko context_search before approving any email or payout change so prior login velocity or device drift alerts surface inside the same turn.

Customer safety rule: when a ticket matches a known benign travel note from a VIP account on hotel Wi-Fi, offer asynchronous video verification instead of a hard payout freeze.`
  },
  {
    filename: 'runbook_06_benign_lookalikes.md',
    content: `# Runbook: Benign Lookalikes & Memory-Poisoning Prevention

Known false-positive traps: (1) Traveling VIPs on hotel Wi-Fi changing countries with trusted primary device and valid FIDO2 passkey. (2) Corporate VPN egress hopping ASNs on managed laptops. (3) Shared household IP addresses across family accounts. (4) Benign browser auto-updates shifting minor User-Agent versions.

Memory hygiene policy: auto-promoting noisy login alerts poisons collective memory and locks out paying customers. Keep single-channel uncorroborated anomalies in learning state or keep_as_memory until corroborated by a second agent and signed off by a human reviewer.

Rollback policy: every human promotion, dismissal, or taught context gap is logged in hitl_decisions with exact Meko tool replies and timestamps.`
  }
];

export const CAMPAIGNS = [
  {
    tag: 'camp_asn20473_stuff',
    label: 'Rotating Hosting ASN Stuffing',
    asnPool: ['AS20473', 'AS14061'],
    countryPool: ['NL', 'RO', 'DE'],
    fpPrefix: 'fp_wd81c2',
    novel: false,
    loginNote: 'burst credential-stuffing 14 failed passwords then login hit via rotating datacenter proxy',
    deviceNote: 'headless chrome webdriver flag true canvas drift mismatched timezone',
    supportNote: 'urgent ticket demanding instant unlock payout bank edit before cutoff',
    payoutNote: 'payout destination change queued immediately after session hijack'
  },
  {
    tag: 'camp_simswap_tel',
    label: 'SIM-Swap MFA Reset Ring',
    asnPool: ['AS21928', 'AS20057'],
    countryPool: ['US', 'CA'],
    fpPrefix: 'fp_em44f0',
    novel: false,
    loginNote: 'sms otp retry spike carrier port-out flag unusual midnight auth window',
    deviceNote: 'fresh android emulator build props spoofed primary sim serial missing',
    supportNote: 'demands immediate phone removal bypass 2fa sms broken claiming airport emergency',
    payoutNote: 'rapid wire payout attempt after sms recovery override'
  },
  {
    tag: 'camp_oauth_consent',
    label: 'OAuth Consent Token Drain',
    asnPool: ['AS16509', 'AS24940'],
    countryPool: ['IE', 'SG', 'US'],
    fpPrefix: 'fp_oa93b7',
    novel: false,
    loginNote: 'oauth consent grant payout.write scope unexpected redirect api token login',
    deviceNote: 'tls ja3 fingerprint drift non-browser automation client script headers',
    supportNote: 'ticket asking to suppress webhook alerts and raise api withdrawal limit',
    payoutNote: 'automated api payout sweep split into 4 micro-transfers'
  },
  {
    tag: 'camp_giftcard_mule',
    label: 'Gift-Card Mule Liquidation',
    asnPool: ['AS4134', 'AS9009'],
    countryPool: ['US', 'GB', 'PH'],
    fpPrefix: 'fp_gc71d9',
    novel: false,
    loginNote: 'residential proxy pool rotation shared exit ip across 5 merchant logins',
    deviceNote: 'shared chrome automation profile hash reused across unrelated merchant accounts',
    supportNote: 'bulk digital gift-card purchase approval request claiming seasonal promo',
    payoutNote: 'gift-card liquidation batch exceeding 3x trailing weekly average'
  },
  {
    tag: 'camp_recovery_se',
    label: 'Cloned KYC Recovery Takeover',
    asnPool: ['AS60781', 'AS49505'],
    countryPool: ['UA', 'PL', 'DE'],
    fpPrefix: 'fp_se22a4',
    novel: false,
    loginNote: 'aged account password reset link replay from new country overnight',
    deviceNote: 'clean spoofing browser fingerprint zero cookie history rapid form paste',
    supportNote: 'cloned kyc dispute transcript quoting prior agent id urgent email change',
    payoutNote: 'payout email change followed by debit instant-cashout attempt'
  },
  {
    tag: 'camp_novel_zeroday',
    label: 'Novel CTAP2 PIN-Bypass Relay (Context Gap)',
    asnPool: ['AS51847', 'AS44477'],
    countryPool: ['EE', 'LV'],
    fpPrefix: 'fp_pk66e1',
    novel: true, // Intentionally absent from initial KB runbooks to trigger real Meko Context Gaps!
    loginNote: 'ctap2_pin_bypass fido_downgrade_loop hid_bridge_quirk attestation_counter_drift',
    deviceNote: 'virtualized_hid_tunnel fido_cable_spoof u2f_counter_rollback',
    supportNote: 'ticket mentions roaming_token_sync_lag asking temporary_fallback_bridge',
    payoutNote: 'stealth beneficiary swap inside batched settlement window'
  }
];

function createRng(seed = 20261223) {
  let a = seed >>> 0;
  return function rng() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

export function generateDataset({ totalEvents = 1500, accountCount = 240, seed = 20261223 } = {}) {
  const rng = createRng(seed);
  const homeAsns = ['AS7922', 'AS7018', 'AS3320', 'AS4766', 'AS5089'];
  const homeCountries = ['US', 'KR', 'GB', 'DE', 'JP'];
  const segments = ['consumer', 'consumer', 'merchant', 'vip'];

  const accounts = [];
  for (let i = 0; i < accountCount; i++) {
    const id = `acct_${String(i + 1).padStart(4, '0')}`;
    accounts.push({
      account_id: id,
      segment: pick(rng, segments),
      home_country: pick(rng, homeCountries),
      home_asn: pick(rng, homeAsns),
      primary_device_id: `dev_pri_${String(i + 1).padStart(4, '0')}`,
      mfa_method: rng() > 0.35 ? 'passkey' : 'totp',
      payout_cooldown_hrs: 24,
      risk_tier: 'normal'
    });
  }

  const baseTime = Date.parse('2026-12-10T00:00:00Z');
  const events = [];

  // Plan 6 coordinated multi-wave campaigns targeting 72 distinct accounts (~288 attack events across 3 waves)
  // Plus ~210 realistic benign lookalikes (~travel VPN, shared household, browser auto-update)
  // Remaining ~1,002 routine events.
  const attackEvents = [];
  let seqIdx = 0;
  for (let cIdx = 0; cIdx < CAMPAIGNS.length; cIdx++) {
    const camp = CAMPAIGNS[cIdx];
    // 12 victim accounts per campaign: 4 in wave 1, 4 in wave 2, 4 in wave 3
    for (let v = 0; v < 12; v++) {
      const acct = accounts[(cIdx * 12 + v) % accounts.length];
      const wave = v < 4 ? 1 : (v < 8 ? 2 : 3);
      const waveBaseMs = baseTime + (wave - 1) * 48 * 3600 * 1000 + (cIdx * 3 + v) * 1800 * 1000;
      const asn = pick(rng, camp.asnPool);
      const country = pick(rng, camp.countryPool);
      const ip = `${185 + cIdx}.${40 + v}.${10 + wave}.${15 + Math.floor(rng() * 200)}`;
      const fp = `${camp.fpPrefix}_${wave}`;
      const dev = `dev_atk_${cIdx}_${v}`;

      const stages = [
        { channel: 'login', offsetMin: 0, text: `${camp.tag} ${asn} ${fp} ${country} ${camp.loginNote}`, extra: { failed_attempts: 9 + Math.floor(rng() * 12), impossible_travel: true, asn_risk: camp.novel ? 0.58 : 0.78 } },
        { channel: 'device', offsetMin: 11, text: `${camp.tag} ${asn} ${fp} ${dev} ${camp.deviceNote}`, extra: { webdriver: camp.tag !== 'camp_simswap_tel' && camp.tag !== 'camp_novel_zeroday', emulator: camp.tag === 'camp_simswap_tel', ctap_anomaly: camp.novel, fp_drift: camp.novel ? 0.62 : 0.84 } },
        { channel: 'support', offsetMin: 24, text: `${camp.tag} ${asn} ${fp} ${camp.supportNote}`, extra: { urgency_score: camp.novel ? 0.52 : 0.81, payout_change_request: true, cloned_script: camp.tag === 'camp_recovery_se' } },
        { channel: 'payout', offsetMin: 35, text: `${camp.tag} ${asn} ${fp} ${camp.payoutNote}`, extra: { amount_usd: 1400 + Math.floor(rng() * 3800), new_beneficiary: true, velocity_ratio: Number((2.5 + rng() * 3.1).toFixed(2)) } }
      ];

      for (const st of stages) {
        attackEvents.push({
          event_id: `evt_atk_${String(++seqIdx).padStart(4, '0')}`,
          wave,
          channel: st.channel,
          account_id: acct.account_id,
          actor_ip: ip,
          asn,
          country,
          device_id: dev,
          fingerprint_hash: fp,
          payload: { ...st.extra, campaign_hint: null, segment: acct.segment },
          summary_text: `Account ${acct.account_id} (${acct.segment}) ${st.channel}: ${st.text}`,
          campaign_tag: camp.tag,
          is_attack: true,
          occurred_at: new Date(waveBaseMs + st.offsetMin * 60 * 1000).toISOString()
        });
      }
    }
  }

  // Generate benign lookalikes (travel VPN, corporate egress, shared household, browser auto-update)
  const lookalikeCount = 210;
  const benignLookalikes = [];
  for (let i = 0; i < lookalikeCount; i++) {
    const acct = accounts[80 + (i % (accounts.length - 80))];
    const wave = (i % 3) + 1;
    const tMs = baseTime + (wave - 1) * 48 * 3600 * 1000 + Math.floor(rng() * 44 * 3600 * 1000);
    const kind = i % 4;
    let channel = 'login';
    let asn = 'AS1239';
    let country = acct.home_country === 'US' ? 'FR' : 'US';
    let dev = acct.primary_device_id;
    let fp = `fp_ok_${acct.account_id}`;
    let extra = {};
    let summary = '';

    if (kind === 0) {
      channel = 'login';
      asn = 'AS1239'; // hotel wifi
      extra = { failed_attempts: 1, impossible_travel: true, mfa_passed: true, hotel_wifi: true, asn_risk: 0.44 };
      summary = `Account ${acct.account_id} (${acct.segment}) login: hotel wifi traveling vip ${asn} primary device ${dev} valid passkey mfa passed`;
    } else if (kind === 1) {
      channel = 'device';
      asn = 'AS15169'; // corporate vpn
      fp = `fp_corp_ua_${acct.account_id}`;
      extra = { webdriver: false, emulator: false, fp_drift: 0.36, browser_auto_update: true, managed_laptop: true };
      summary = `Account ${acct.account_id} (${acct.segment}) device: corporate vpn managed laptop browser auto-update minor ua shift primary device ${dev}`;
    } else if (kind === 2) {
      channel = 'support';
      asn = acct.home_asn;
      country = acct.home_country;
      extra = { urgency_score: 0.45, payout_change_request: false, travel_note: true };
      summary = `Account ${acct.account_id} (${acct.segment}) support: advance travel notice asking normal card limit check primary device ${dev}`;
    } else {
      channel = 'payout';
      asn = acct.home_asn;
      country = acct.home_country;
      extra = { amount_usd: 280 + Math.floor(rng() * 450), new_beneficiary: false, shared_household_ip: true, velocity_ratio: 1.1 };
      summary = `Account ${acct.account_id} (${acct.segment}) payout: shared household ip recurring payout existing beneficiary ${dev}`;
    }

    benignLookalikes.push({
      event_id: `evt_ben_lk_${String(i + 1).padStart(4, '0')}`,
      wave,
      channel,
      account_id: acct.account_id,
      actor_ip: `98.${20 + (i % 90)}.${10 + wave}.${5 + (i % 200)}`,
      asn,
      country,
      device_id: dev,
      fingerprint_hash: fp,
      payload: { ...extra, benign_lookalike: true, segment: acct.segment },
      summary_text: summary,
      campaign_tag: null,
      is_attack: false,
      occurred_at: new Date(tMs).toISOString()
    });
  }

  // Routine benign traffic to reach exact totalEvents (1,500)
  const routineCount = Math.max(0, totalEvents - attackEvents.length - benignLookalikes.length);
  const routineEvents = [];
  for (let i = 0; i < routineCount; i++) {
    const acct = accounts[Math.floor(rng() * accounts.length)];
    const wave = (i % 3) + 1;
    const tMs = baseTime + (wave - 1) * 48 * 3600 * 1000 + Math.floor(rng() * 46 * 3600 * 1000);
    const channel = pick(rng, ['login', 'login', 'device', 'support', 'payout']);
    routineEvents.push({
      event_id: `evt_ok_${String(i + 1).padStart(4, '0')}`,
      wave,
      channel,
      account_id: acct.account_id,
      actor_ip: `24.${10 + (i % 150)}.${3 + (i % 80)}.${12 + (i % 220)}`,
      asn: acct.home_asn,
      country: acct.home_country,
      device_id: acct.primary_device_id,
      fingerprint_hash: `fp_ok_${acct.account_id}`,
      payload: { failed_attempts: 0, mfa_passed: true, fp_drift: 0.05, urgency_score: 0.08, amount_usd: channel === 'payout' ? 120 + Math.floor(rng() * 350) : 0, segment: acct.segment },
      summary_text: `Account ${acct.account_id} (${acct.segment}) ${channel}: routine trusted session from ${acct.home_asn} ${acct.home_country} ${acct.primary_device_id}`,
      campaign_tag: null,
      is_attack: false,
      occurred_at: new Date(tMs).toISOString()
    });
  }

  events.push(...attackEvents, ...benignLookalikes, ...routineEvents);
  events.sort((a, b) => a.wave - b.wave || a.occurred_at.localeCompare(b.occurred_at) || a.event_id.localeCompare(b.event_id));
  events.forEach((ev, idx) => { ev.seq_no = idx + 1; });

  return { accounts, events, campaigns: CAMPAIGNS, runbooks: INITIAL_RUNBOOKS };
}
