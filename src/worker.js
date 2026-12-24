// ============================================================================
// ATTESTA // STANDING & VERIFICATION REGISTRY — CLOUDFLARE WORKER
// ============================================================================

const FREE_WEBMAIL_DOMAINS = new Set([
  "gmail.com", "googlemail.com", "yahoo.com", "yahoo.ca", "yahoo.co.uk",
  "outlook.com", "hotmail.com", "live.com", "msn.com", "icloud.com",
  "me.com", "mac.com", "aol.com", "proton.me", "protonmail.com",
  "zoho.com", "gmx.com", "mail.com", "yandex.com", "tutanota.com"
]);

const CATALOG = {
  private_standard_mo: { name: "ATTESTA Private — Standard (Monthly)", mode: "subscription", amount: 1900, interval: "month" },
  private_standard_yr: { name: "ATTESTA Private — Standard (Annual)", mode: "subscription", amount: 14900, interval: "year" },
  private_black_mo:    { name: "ATTESTA Private — Black (Monthly)", mode: "subscription", amount: 9900, interval: "month" },
  private_black_yr:    { name: "ATTESTA Private — Black (Annual + Metal Card)", mode: "subscription", amount: 90000, interval: "year" },
  physical_card:       { name: "ATTESTA Machined Titanium / NFC Card Issuance", mode: "payment", amount: 7500 },
  corp_desk_mo:        { name: "ATTESTA Corporate Desk (25 Verifications/mo)", mode: "subscription", amount: 19900, interval: "month", credits: 25 },
  corp_scale_mo:       { name: "ATTESTA Corporate Scale (100 Verifications/mo)", mode: "subscription", amount: 49900, interval: "month", credits: 100 }
};

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;

    if (request.method === "OPTIONS" && path.startsWith("/api/")) {
      return new Response(null, { headers: corsHeaders(env) });
    }

    try {
      // --- PUBLIC LOOKUP & ESCROW PASS ---
      if (path.startsWith("/api/lookup/") && request.method === "GET") {
        const handle = decodeURIComponent(path.replace("/api/lookup/", "")).trim().toUpperCase();
        const token = url.searchParams.get("token") || "";
        return await handlePublicLookup(handle, token, env);
      }

      // --- CHECKOUT & COURTESY ACCESS ---
      if (path === "/api/checkout" && request.method === "POST") {
        return await handleCheckout(request, env);
      }

      // --- STRIPE WEBHOOK (Subscriptions + Stripe Identity KYC) ---
      if (path === "/api/webhook/stripe" && request.method === "POST") {
        return await handleStripeWebhook(request, env);
      }

      // --- MEMBER PORTAL: CLAIMS, ESCROW & R2 DOC UPLOAD ---
      if (path === "/api/member/me" && request.method === "GET") {
        return await handleMemberMe(request, env);
      }
      if (path === "/api/claims/submit" && request.method === "POST") {
        return await handleSubmitClaim(request, env);
      }
      if (path === "/api/claims/upload" && request.method === "POST") {
        return await handleUploadDoc(request, env);
      }
      if (path === "/api/escrow/create" && request.method === "POST") {
        return await handleCreateEscrowToken(request, env);
      }

      // --- COUNTERPARTY ATTESTATION & CASCADE REVOCATION ---
      if (path.startsWith("/api/attest/") && request.method === "GET") {
        const token = path.replace("/api/attest/", "").trim();
        return await handleGetAttestation(token, env);
      }
      if (path === "/api/attest/confirm" && request.method === "POST") {
        return await handleConfirmAttestation(request, env);
      }
      if (path === "/api/attest/revoke" && request.method === "POST") {
        return await handleRevokeAttestation(request, env);
      }

      // --- CORPORATE PORTAL & DNS DOMAIN OWNERSHIP VERIFICATION ---
      if (path === "/api/corporate/overview" && request.method === "GET") {
        return await handleCorporateOverview(request, env);
      }
      if (path === "/api/corporate/verify-domain" && request.method === "POST") {
        return await handleVerifyCorporateDomain(request, env);
      }
      if (path === "/api/corporate/request" && request.method === "POST") {
        return await handleCreateCorporateRequest(request, env);
      }

      // --- EMBEDDABLE LIVE TRUST SEAL SVG ---
      if (path.startsWith("/seal/") && path.endsWith(".svg") && request.method === "GET") {
        const slug = path.replace("/seal/", "").replace(".svg", "").trim().toLowerCase();
        return await handleTrustSealSvg(slug, env);
      }

      // --- STATIC ASSETS (Frontend HTML/CSS/JS) ---
      return await env.ASSETS.fetch(request);
    } catch (err) {
      return json({ error: err.message || "Internal Registry Error" }, 500, env);
    }
  }
};

// ============================================================================
// 1. PUBLIC LOOKUP (Enforces Escrow Name-Shield + Scoped View Passes)
// ============================================================================
async function handlePublicLookup(handle, revealToken, env) {
  const member = await env.DB.prepare(
    `SELECT attesta_handle, legal_name, headline_role, tier, kyc_status, escrow_locked, updated_at
     FROM identities WHERE attesta_handle = ?`
  ).bind(handle).first();

  if (!member) {
    return json({ found: false, error: "No active standing record matches that registry handle." }, 404, env);
  }

  let nameRevealed = member.escrow_locked === 0;
  let revealScope = null;

  if (!nameRevealed && revealToken) {
    const pass = await env.DB.prepare(
      `SELECT * FROM escrow_tokens WHERE token = ? AND attesta_handle = ? AND expires_at > datetime('now') AND views_count < max_views`
    ).bind(revealToken, handle).first();

    if (pass) {
      nameRevealed = true;
      revealScope = { expires_at: pass.expires_at, recipient_hint: pass.recipient_hint };
      await env.DB.prepare(`UPDATE escrow_tokens SET views_count = views_count + 1 WHERE id = ?`).bind(pass.id).run();
    }
  }

  const { results: claims } = await env.DB.prepare(
    `SELECT id, claim_type, display_label, verifier_domain, verification_tier, status, verified_at, expires_at
     FROM claims WHERE attesta_handle = ? AND status IN ('verified', 'under_review', 'expired')
     ORDER BY verified_at DESC`
  ).bind(handle).all();

  return json({
    found: true,
    record: {
      handle: member.attesta_handle,
      display_name: nameRevealed ? member.legal_name : "ESCROW PROTECTED",
      name_revealed: nameRevealed,
      reveal_scope: revealScope,
      headline_role: member.headline_role,
      tier: member.tier,
      kyc_status: member.kyc_status,
      updated_at: member.updated_at,
      claims
    }
  }, 200, env);
}

// ============================================================================
// 2. CHECKOUT + PRIVATE COURTESY ACCESS CODES
// ============================================================================
async function handleCheckout(request, env) {
  const body = await request.json();
  const { sku, email, name, company_name, domain, courtesy_code } = body;
  const cleanEmail = String(email || "").trim().toLowerCase();

  if (!cleanEmail || !cleanEmail.includes("@")) {
    return json({ error: "Valid email address required." }, 400, env);
  }

  // Private Courtesy Access bypass (for hand-picked VIPs/creators — never advertised publicly)
  if (courtesy_code && env.COURTESY_SECRET && courtesy_code.trim() === env.COURTESY_SECRET.trim()) {
    const provisioned = await provisionMember(env, { email: cleanEmail, name: name || "Registry Member", tier: "private_black" });
    return json({ ok: true, courtesy: true, handle: provisioned.handle, portal_token: provisioned.api_token }, 200, env);
  }

  const item = CATALOG[sku];
  if (!item) return json({ error: "Invalid plan selected." }, 400, env);
  if (!env.STRIPE_SECRET_KEY) return json({ error: "Stripe not configured yet." }, 503, env);

  const origin = env.PUBLIC_ORIGIN || new URL(request.url).origin;
  const form = new URLSearchParams();
  form.append("mode", item.mode);
  form.append("customer_email", cleanEmail);
  form.append("success_url", `${origin}/?checkout=success&session_id={CHECKOUT_SESSION_ID}`);
  form.append("cancel_url", `${origin}/?checkout=cancelled`);
  form.append("line_items[0][price_data][currency]", "usd");
  form.append("line_items[0][price_data][product_data][name]", item.name);
  form.append("line_items[0][price_data][unit_amount]", String(item.amount));
  if (item.mode === "subscription") {
    form.append("line_items[0][price_data][recurring][interval]", item.interval);
  }
  form.append("line_items[0][quantity]", "1");
  form.append("metadata[sku]", sku);
  form.append("metadata[email]", cleanEmail);
  form.append("metadata[name]", String(name || "").slice(0, 120));
  if (company_name) form.append("metadata[company_name]", String(company_name).slice(0, 120));
  if (domain) form.append("metadata[domain]", normalizeDomain(domain));

  const res = await fetch("https://api.stripe.com/v1/checkout/sessions", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.STRIPE_SECRET_KEY}`,
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: form.toString()
  });

  const session = await res.json();
  if (!res.ok) return json({ error: session.error?.message || "Stripe checkout failed." }, 400, env);

  return json({ ok: true, url: session.url }, 200, env);
}

// ============================================================================
// 3. STRIPE WEBHOOK (Provisions Accounts + Stripe Identity KYC)
// ============================================================================
async function handleStripeWebhook(request, env) {
  const rawBody = await request.text();
  const sigHeader = request.headers.get("stripe-signature") || "";

  if (env.STRIPE_WEBHOOK_SECRET) {
    const valid = await verifyStripeSignature(rawBody, sigHeader, env.STRIPE_WEBHOOK_SECRET);
    if (!valid) return json({ error: "Invalid Stripe signature" }, 400, env);
  }

  const event = JSON.parse(rawBody);

  if (event.type === "checkout.session.completed") {
    const s = event.data.object;
    const meta = s.metadata || {};
    const sku = meta.sku || "";
    const email = (meta.email || s.customer_details?.email || "").toLowerCase();

    if (sku.startsWith("corp_")) {
      const credits = CATALOG[sku]?.credits || 25;
      const org = await provisionCorporateOrg(env, {
        company_name: meta.company_name || "Verified Organization",
        domain: meta.domain || email.split("@")[1] || "",
        admin_email: email,
        plan: sku,
        credits,
        stripe_customer_id: s.customer,
        stripe_subscription_id: s.subscription
      });
      await sendEmail(env, email, "ATTESTA Corporate Desk Activated",
        `<p>Your Corporate Desk for <strong>${org.company_name}</strong> is active (${credits} monthly verifications).</p>
         <p><strong>Portal Access Key:</strong> <code>${org.portal_key}</code></p>
         <p><strong>Domain Ownership TXT Record:</strong> Add <code>attesta-verify=${org.dns_verify_token}</code> to DNS for <code>${org.domain}</code> to unlock your live Trust Seal.</p>`
      );
    } else if (sku === "physical_card") {
      await env.DB.prepare(`UPDATE identities SET physical_card_ordered = 1, updated_at = datetime('now') WHERE email = ?`).bind(email).run();
    } else {
      const tier = sku.includes("black") ? "private_black" : "private_standard";
      const member = await provisionMember(env, {
        email,
        name: meta.name || s.customer_details?.name || "Registry Member",
        tier,
        stripe_customer_id: s.customer,
        stripe_subscription_id: s.subscription,
        physical_card_ordered: sku === "private_black_yr" ? 1 : 0
      });
      await sendEmail(env, email, `ATTESTA Standing Issued — ${member.handle}`,
        `<p>Your registry handle is live: <strong>${member.handle}</strong>.</p>
         <p><strong>Member Portal Token:</strong> <code>${member.api_token}</code></p>
         <p>Next step: log into your portal to submit your first corporate-domain claim.</p>`
      );
    }
  }

  if (event.type === "identity.verification_session.verified") {
    const email = (event.data.object?.metadata?.email || "").toLowerCase();
    if (email) {
      await env.DB.prepare(`UPDATE identities SET kyc_status = 'verified', updated_at = datetime('now') WHERE email = ?`).bind(email).run();
    }
  }

  return json({ received: true }, 200, env);
}

// ============================================================================
// 4. MEMBER CLAIMS, COUNTERPARTY ATTESTATION & CASCADE REVOCATION
// ============================================================================
async function handleMemberMe(request, env) {
  const token = (request.headers.get("X-Member-Token") || "").trim();
  if (!token) return json({ error: "Missing member token" }, 401, env);

  const member = await env.DB.prepare(`SELECT * FROM identities WHERE api_token = ?`).bind(token).first();
  if (!member) return json({ error: "Invalid member token" }, 401, env);

  const { results: claims } = await env.DB.prepare(`SELECT * FROM claims WHERE attesta_handle = ? ORDER BY created_at DESC`).bind(member.attesta_handle).all();
  return json({ ok: true, member, claims }, 200, env);
}

async function handleSubmitClaim(request, env) {
  const token = (request.headers.get("X-Member-Token") || "").trim();
  const member = await env.DB.prepare(`SELECT * FROM identities WHERE api_token = ?`).bind(token).first();
  if (!member) return json({ error: "Unauthorized" }, 401, env);

  const { claim_type, display_label, verifier_email } = await request.json();
  const cleanVerifier = String(verifier_email || "").trim().toLowerCase();
  const domain = cleanVerifier.split("@")[1] || "";

  if (!display_label || !domain) return json({ error: "Claim label and corporate verifier email required." }, 400, env);
  if (FREE_WEBMAIL_DOMAINS.has(domain)) {
    return json({ error: "Free webmail domains (Gmail, Yahoo, Outlook, Proton) are blocked. Provide a verifiable corporate or institutional email." }, 400, env);
  }

  const flagged = await env.DB.prepare(`SELECT reason FROM domain_flags WHERE domain = ?`).bind(domain).first();
  if (flagged) return json({ error: `Verifier domain ${domain} is restricted from issuing attestations.` }, 403, env);

  const attestToken = randomHex(20);
  await env.DB.prepare(
    `INSERT INTO claims (attesta_handle, claim_type, display_label, verifier_email, verifier_domain, verification_tier, status, attest_token)
     VALUES (?, ?, ?, ?, ?, 2, 'pending', ?)`
  ).bind(member.attesta_handle, claim_type || "employment", display_label.slice(0, 180), cleanVerifier, domain, attestToken).run();

  const origin = env.PUBLIC_ORIGIN || new URL(request.url).origin;
  const attestLink = `${origin}/?attest=${attestToken}`;

  await sendEmail(env, cleanVerifier, `ATTESTA Counterparty Confirmation Requested — ${member.legal_name}`,
    `<p><strong>${member.legal_name}</strong> (${member.attesta_handle}) has listed you as a corporate counterparty to verify:</p>
     <blockquote><strong>${display_label}</strong></blockquote>
     <p>Confirming binds your corporate domain (<code>${domain}</code>) and cryptographic timestamp to this standing record. Material misrepresentation results in permanent domain blacklisting and registry revocation.</p>
     <p><a href="${attestLink}">Inspect & Confirm or Decline Attestation →</a></p>`
  );

  return json({ ok: true, status: "pending", verifier_domain: domain }, 200, env);
}

async function handleGetAttestation(attestToken, env) {
  const row = await env.DB.prepare(
    `SELECT c.id, c.attesta_handle, c.claim_type, c.display_label, c.verifier_domain, c.status, i.legal_name
     FROM claims c JOIN identities i ON c.attesta_handle = i.attesta_handle
     WHERE c.attest_token = ?`
  ).bind(attestToken).first();

  if (!row) return json({ error: "Attestation token not found." }, 404, env);
  return json({ ok: true, claim: row }, 200, env);
}

async function handleConfirmAttestation(request, env) {
  const { attest_token, accepted_covenant } = await request.json();
  if (!accepted_covenant) return json({ error: "You must execute the binding declaration before confirming." }, 400, env);

  const claim = await env.DB.prepare(`SELECT * FROM claims WHERE attest_token = ? AND status = 'pending'`).bind(attest_token).first();
  if (!claim) return json({ error: "Pending attestation not found." }, 404, env);

  const ip = request.headers.get("CF-Connecting-IP") || "0.0.0.0";
  const ipHash = await sha256Hex(ip);
  const covenantHash = await sha256Hex(`${claim.id}|${claim.verifier_email}|${Date.now()}|CONFIRMED`);

  await env.DB.prepare(
    `UPDATE claims SET status = 'verified', verified_at = datetime('now'), expires_at = datetime('now', '+365 days') WHERE id = ?`
  ).bind(claim.id).run();

  await env.DB.prepare(
    `INSERT INTO counterparty_logs (claim_id, verifier_email, verifier_domain, action, covenant_hash, ip_hash)
     VALUES (?, ?, ?, 'confirmed', ?, ?)`
  ).bind(claim.id, claim.verifier_email, claim.verifier_domain, covenantHash, ipHash).run();

  return json({ ok: true, status: "verified", covenant_hash: covenantHash }, 200, env);
}

// Cascade Revocation: if a verifier revokes or is flagged for fraud, invalidate record + cascade review
async function handleRevokeAttestation(request, env) {
  const { attest_token, flag_fraud } = await request.json();
  const claim = await env.DB.prepare(`SELECT * FROM claims WHERE attest_token = ?`).bind(attest_token).first();
  if (!claim) return json({ error: "Attestation not found." }, 404, env);

  const ipHash = await sha256Hex(request.headers.get("CF-Connecting-IP") || "0.0.0.0");
  const covenantHash = await sha256Hex(`${claim.id}|${claim.verifier_email}|${Date.now()}|REVOKED`);

  await env.DB.prepare(`UPDATE claims SET status = 'revoked' WHERE id = ?`).bind(claim.id).run();
  await env.DB.prepare(
    `INSERT INTO counterparty_logs (claim_id, verifier_email, verifier_domain, action, covenant_hash, ip_hash)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(claim.id, claim.verifier_email, claim.verifier_domain, flag_fraud ? "flagged_fraud" : "revoked", covenantHash, ipHash).run();

  if (flag_fraud && claim.verifier_email) {
    // Cascade: place all other claims vouched by this verifier under review + revoke verifier's own standing if they hold one
    await env.DB.prepare(`UPDATE claims SET status = 'under_review' WHERE verifier_email = ? AND status = 'verified'`).bind(claim.verifier_email).run();
    await env.DB.prepare(`UPDATE identities SET kyc_status = 'revoked' WHERE email = ?`).bind(claim.verifier_email).run();
  }

  return json({ ok: true, status: "revoked" }, 200, env);
}

// Temp Document Upload to R2 (configure 7-day auto-purge lifecycle rule on attesta-vault bucket)
async function handleUploadDoc(request, env) {
  const token = (request.headers.get("X-Member-Token") || "").trim();
  const member = await env.DB.prepare(`SELECT attesta_handle FROM identities WHERE api_token = ?`).bind(token).first();
  if (!member) return json({ error: "Unauthorized" }, 401, env);

  const key = `audit/${member.attesta_handle}/${Date.now()}-${randomHex(6)}.bin`;
  await env.VAULT.put(key, request.body, {
    httpMetadata: { contentType: request.headers.get("Content-Type") || "application/octet-stream" }
  });

  return json({ ok: true, r2_doc_key: key, retention_policy: "Auto-purged after 7 days" }, 200, env);
}

async function handleCreateEscrowToken(request, env) {
  const memberToken = (request.headers.get("X-Member-Token") || "").trim();
  const member = await env.DB.prepare(`SELECT attesta_handle FROM identities WHERE api_token = ?`).bind(memberToken).first();
  if (!member) return json({ error: "Unauthorized" }, 401, env);

  const { hours = 48, max_views = 5, recipient_hint = "" } = await request.json();
  const safeHours = Math.min(Math.max(Number(hours) || 48, 1), 168);
  const revealToken = randomHex(16);

  await env.DB.prepare(
    `INSERT INTO escrow_tokens (token, attesta_handle, recipient_hint, max_views, expires_at)
     VALUES (?, ?, ?, ?, datetime('now', '+' || ? || ' hours'))`
  ).bind(revealToken, member.attesta_handle, recipient_hint.slice(0, 100), Math.min(Number(max_views) || 5, 50), safeHours).run();

  const origin = env.PUBLIC_ORIGIN || new URL(request.url).origin;
  return json({
    ok: true,
    reveal_url: `${origin}/?lookup=${member.attesta_handle}&token=${revealToken}`,
    expires_in_hours: safeHours
  }, 200, env);
}

// ============================================================================
// 5. CORPORATE PORTAL, DNS TXT VERIFICATION & LIVE TRUST SEAL SVG
// ============================================================================
async function handleCorporateOverview(request, env) {
  const key = (request.headers.get("X-Corporate-Key") || "").trim();
  const org = await env.DB.prepare(`SELECT * FROM corporate_orgs WHERE portal_key = ?`).bind(key).first();
  if (!org) return json({ error: "Invalid corporate portal key." }, 401, env);

  const { results: requests } = await env.DB.prepare(
    `SELECT * FROM verification_requests WHERE org_id = ? ORDER BY created_at DESC LIMIT 50`
  ).bind(org.id).all();

  return json({ ok: true, org, requests }, 200, env);
}

// Live DNS TXT check via Cloudflare DNS-over-HTTPS
async function handleVerifyCorporateDomain(request, env) {
  const key = (request.headers.get("X-Corporate-Key") || "").trim();
  const org = await env.DB.prepare(`SELECT * FROM corporate_orgs WHERE portal_key = ?`).bind(key).first();
  if (!org) return json({ error: "Unauthorized" }, 401, env);

  const expected = `attesta-verify=${org.dns_verify_token}`;
  const dohRes = await fetch(`https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(org.domain)}&type=TXT`, {
    headers: { Accept: "application/dns-json" }
  });
  const dns = await dohRes.json();
  const matched = (dns.Answer || []).some((ans) => String(ans.data || "").includes(expected));

  if (!matched) {
    return json({ ok: false, verified: false, expected_txt: expected, message: `TXT record not detected yet on ${org.domain}.` }, 200, env);
  }

  await env.DB.prepare(`UPDATE corporate_orgs SET domain_verified = 1 WHERE id = ?`).bind(org.id).run();
  return json({ ok: true, verified: true, seal_url: `${env.PUBLIC_ORIGIN}/seal/${org.org_slug}.svg` }, 200, env);
}

async function handleCreateCorporateRequest(request, env) {
  const key = (request.headers.get("X-Corporate-Key") || "").trim();
  const org = await env.DB.prepare(`SELECT * FROM corporate_orgs WHERE portal_key = ?`).bind(key).first();
  if (!org) return json({ error: "Unauthorized" }, 401, env);
  if (org.credits_remaining <= 0) return json({ error: "Monthly verification quota exhausted. Upgrade tier to continue." }, 402, env);

  const { target_email, target_name, context_label } = await request.json();
  const cleanTarget = String(target_email || "").trim().toLowerCase();
  if (!cleanTarget.includes("@")) return json({ error: "Valid recipient email required." }, 400, env);

  const reqCode = `REQ-${randomHex(4).toUpperCase()}`;
  await env.DB.prepare(
    `INSERT INTO verification_requests (org_id, request_code, target_email, target_name, context_label) VALUES (?, ?, ?, ?, ?)`
  ).bind(org.id, reqCode, cleanTarget, String(target_name || "").slice(0, 100), String(context_label || "Pre-Engagement Standing Check").slice(0, 120)).run();

  await env.DB.prepare(`UPDATE corporate_orgs SET credits_remaining = credits_remaining - 1 WHERE id = ?`).bind(org.id).run();

  const origin = env.PUBLIC_ORIGIN || new URL(request.url).origin;
  await sendEmail(env, cleanTarget, `${org.company_name} Requested Your ATTESTA Standing`,
    `<p><strong>${org.company_name}</strong> (${org.domain}) has requested your verified ATTESTA standing for: <strong>${context_label || "Standing Verification"}</strong>.</p>
     <p>If you are already ATTESTA'd, share your scoped reveal pass. Otherwise, complete onboarding here:</p>
     <p><a href="${origin}/?request=${reqCode}">Respond to Verification Request (${reqCode}) →</a></p>`
  );

  return json({ ok: true, request_code: reqCode, credits_remaining: org.credits_remaining - 1 }, 200, env);
}

async function handleTrustSealSvg(slug, env) {
  const org = await env.DB.prepare(`SELECT company_name, domain_verified FROM corporate_orgs WHERE org_slug = ?`).bind(slug).first();
  const active = org && org.domain_verified === 1;
  const label = active ? "SCREENED VIA ATTESTA" : "ATTESTA // UNVERIFIED";
  const dotColor = active ? "#15803D" : "#94A3B8";

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="210" height="36" viewBox="0 0 210 36">
    <rect x="0.5" y="0.5" width="209" height="35" rx="4" fill="#0F172A" stroke="#334155"/>
    <circle cx="18" cy="18" r="4" fill="${dotColor}"/>
    <text x="30" y="22" fill="#F8FAFC" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="11" font-weight="600" letter-spacing="1.1">${label}</text>
  </svg>`;

  return new Response(svg, {
    headers: { "Content-Type": "image/svg+xml", "Cache-Control": "public, max-age=300" }
  });
}

// ============================================================================
// HELPERS
// ============================================================================
async function provisionMember(env, { email, name, tier, stripe_customer_id = null, stripe_subscription_id = null, physical_card_ordered = 0 }) {
  const existing = await env.DB.prepare(`SELECT attesta_handle, api_token FROM identities WHERE email = ?`).bind(email).first();
  if (existing) {
    await env.DB.prepare(`UPDATE identities SET tier = ?, physical_card_ordered = MAX(physical_card_ordered, ?), updated_at = datetime('now') WHERE email = ?`)
      .bind(tier, physical_card_ordered, email).run();
    return { handle: existing.attesta_handle, api_token: existing.api_token };
  }
  const handle = `ATT-${Math.floor(1000 + Math.random() * 9000)}-${randomHex(1).toUpperCase()}`;
  const api_token = `att_mem_${randomHex(16)}`;
  await env.DB.prepare(
    `INSERT INTO identities (attesta_handle, email, legal_name, tier, stripe_customer_id, stripe_subscription_id, physical_card_ordered, api_token)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(handle, email, name, tier, stripe_customer_id, stripe_subscription_id, physical_card_ordered, api_token).run();
  return { handle, api_token };
}

async function provisionCorporateOrg(env, { company_name, domain, admin_email, plan, credits, stripe_customer_id, stripe_subscription_id }) {
  const cleanDomain = normalizeDomain(domain);
  const org_slug = cleanDomain.replace(/[^a-z0-9]/g, "-").slice(0, 40) || `org-${randomHex(3)}`;
  const dns_verify_token = randomHex(12);
  const portal_key = `att_corp_${randomHex(16)}`;

  await env.DB.prepare(
    `INSERT INTO corporate_orgs (org_slug, company_name, domain, dns_verify_token, admin_email, plan, credits_remaining, stripe_customer_id, stripe_subscription_id, portal_key)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(domain) DO UPDATE SET plan = excluded.plan, credits_remaining = excluded.credits_remaining`
  ).bind(org_slug, company_name, cleanDomain, dns_verify_token, admin_email, plan, credits, stripe_customer_id, stripe_subscription_id, portal_key).run();

  return await env.DB.prepare(`SELECT * FROM corporate_orgs WHERE domain = ?`).bind(cleanDomain).first();
}

async function sendEmail(env, to, subject, html) {
  if (!env.RESEND_API_KEY) return;
  await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
    body: JSON.stringify({ from: env.FROM_EMAIL, to: [to], subject, html })
  });
}

async function verifyStripeSignature(payload, sigHeader, secret) {
  const parts = Object.fromEntries(sigHeader.split(",").map((p) => p.split("=")));
  if (!parts.t || !parts.v1) return false;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${parts.t}.${payload}`));
  const expected = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return expected === parts.v1;
}

function normalizeDomain(d) {
  return String(d || "").trim().toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").split("/")[0];
}

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return [...arr].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function sha256Hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function corsHeaders(env) {
  return {
    "Access-Control-Allow-Origin": env.PUBLIC_ORIGIN || "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, X-Member-Token, X-Corporate-Key"
  };
}

function json(data, status, env) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(env) }
  });
}
