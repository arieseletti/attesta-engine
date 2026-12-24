-- 1. Verified Individuals (Members)
CREATE TABLE IF NOT EXISTS identities (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attesta_handle TEXT UNIQUE NOT NULL,        -- e.g. ATT-8841-X
  email TEXT UNIQUE NOT NULL,
  legal_name TEXT NOT NULL,
  headline_role TEXT DEFAULT '',              -- Masked role shown in Escrow mode
  tier TEXT DEFAULT 'private_standard',       -- private_standard | private_black | courtesy
  kyc_status TEXT DEFAULT 'pending',          -- pending | verified | revoked
  escrow_locked INTEGER DEFAULT 1,            -- 1 = legal name masked by default
  physical_card_ordered INTEGER DEFAULT 0,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  api_token TEXT UNIQUE NOT NULL,             -- Member session/portal key
  created_at TEXT DEFAULT (datetime('now')),
  updated_at TEXT DEFAULT (datetime('now'))
);

-- 2. Individual Claims on a Member's Ledger
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  attesta_handle TEXT NOT NULL,
  claim_type TEXT NOT NULL,                   -- employment | credential | entity | revenue_band
  display_label TEXT NOT NULL,                -- e.g. "VP of Engineering — Stripe"
  verifier_email TEXT,
  verifier_domain TEXT,
  verification_tier INTEGER DEFAULT 2,        -- 1=Domain/OAuth, 2=Counterparty, 3=Doc Audit
  status TEXT DEFAULT 'pending',              -- pending | verified | under_review | revoked | expired
  attest_token TEXT UNIQUE,                   -- Magic link token for counterparty
  r2_doc_key TEXT,                            -- Temp R2 object key (auto-purged in 7d)
  verified_at TEXT,
  expires_at TEXT,                            -- 12-month staleness clock
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (attesta_handle) REFERENCES identities(attesta_handle)
);

-- 3. Cryptographic Audit Trail for Counterparty Confirmations & Revocations
CREATE TABLE IF NOT EXISTS counterparty_logs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  claim_id INTEGER NOT NULL,
  verifier_email TEXT NOT NULL,
  verifier_domain TEXT NOT NULL,
  action TEXT NOT NULL,                       -- confirmed | revoked | flagged_fraud
  covenant_hash TEXT NOT NULL,                -- SHA-256 of declaration + email + timestamp
  ip_hash TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (claim_id) REFERENCES claims(id)
);

-- 4. Scoped Escrow Reveal Links (Selective Disclosure)
CREATE TABLE IF NOT EXISTS escrow_tokens (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token TEXT UNIQUE NOT NULL,
  attesta_handle TEXT NOT NULL,
  recipient_hint TEXT DEFAULT '',             -- Optional recipient email/domain note
  views_count INTEGER DEFAULT 0,
  max_views INTEGER DEFAULT 10,
  expires_at TEXT NOT NULL,
  created_at TEXT DEFAULT (datetime('now')),
  FOREIGN KEY (attesta_handle) REFERENCES identities(attesta_handle)
);

-- 5. Corporate Desk Accounts
CREATE TABLE IF NOT EXISTS corporate_orgs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_slug TEXT UNIQUE NOT NULL,              -- Used for /seal/:org_slug.svg
  company_name TEXT NOT NULL,
  domain TEXT UNIQUE NOT NULL,                -- e.g. acmecapital.com
  dns_verify_token TEXT NOT NULL,             -- attesta-verify=<token>
  domain_verified INTEGER DEFAULT 0,
  admin_email TEXT NOT NULL,
  plan TEXT DEFAULT 'corp_desk',              -- corp_desk | corp_scale
  credits_remaining INTEGER DEFAULT 25,
  stripe_customer_id TEXT,
  stripe_subscription_id TEXT,
  portal_key TEXT UNIQUE NOT NULL,
  created_at TEXT DEFAULT (datetime('now'))
);

-- 6. Outbound Corporate Verification Requests
CREATE TABLE IF NOT EXISTS verification_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id INTEGER NOT NULL,
  request_code TEXT UNIQUE NOT NULL,
  target_email TEXT NOT NULL,
  target_name TEXT DEFAULT '',
  context_label TEXT DEFAULT 'Hiring / Role Verification',
  linked_handle TEXT,
  status TEXT DEFAULT 'sent',                 -- sent | completed | expired
  created_at TEXT DEFAULT (datetime('now')),
  completed_at TEXT,
  FOREIGN KEY (org_id) REFERENCES corporate_orgs(id)
);

-- 7. Blacklisted / Revoked Domains & Fraud Deterrence
CREATE TABLE IF NOT EXISTS domain_flags (
  domain TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  flagged_at TEXT DEFAULT (datetime('now'))
);

-- Seed 2 Live Specimen Records so the Public Lookup works immediately on Day 1
INSERT OR IGNORE INTO identities (attesta_handle, email, legal_name, headline_role, tier, kyc_status, escrow_locked, api_token)
VALUES
  ('ATT-8841-X', 'specimen1@attesta.internal', 'Marcus Vance', 'Principal · Tier-1 Infrastructure & Capital', 'private_black', 'verified', 1, 'demo_token_8841'),
  ('ATT-4092-M', 'specimen2@attesta.internal', 'Claire Lindholm', 'Director of Clinical Operations · Healthcare', 'private_standard', 'verified', 1, 'demo_token_4092');

INSERT OR IGNORE INTO claims (attesta_handle, claim_type, display_label, verifier_domain, verification_tier, status, verified_at, expires_at)
VALUES
  ('ATT-8841-X', 'employment', 'Managing Director — Northbridge Capital (2022–Present)', 'northbridgecap.com', 2, 'verified', datetime('now', '-18 days'), datetime('now', '+347 days')),
  ('ATT-8841-X', 'credential', 'CFA Charterholder — Active Standing', 'cfainstitute.org', 1, 'verified', datetime('now', '-42 days'), datetime('now', '+323 days')),
  ('ATT-4092-M', 'employment', 'Director of Operations — St. Jude Diagnostics', 'stjudediag.org', 2, 'verified', datetime('now', '-9 days'), datetime('now', '+356 days'));
