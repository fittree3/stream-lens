# Stream Lens Payments — Architecture Plan

## Goals
Add public customer accounts, paid plans, PromptPay checkout, automatic slip verification, entitlements, and an admin console without changing the production `main` branch.

## Existing application baseline
- Node.js HTTP server with static HTML/CSS/JavaScript.
- `npm start` runs `node server.js`; Node.js >=20.
- Keep the current video discovery/player routes working.
- Implement this feature on the isolated `stream-lens-payments` branch first.

## Recommended architecture
- Existing Node.js server remains the application/API entry point.
- Supabase Auth for customer sign-in.
- Supabase Postgres for profiles, plans, invoices, proof metadata, entitlements, receipts, and audit events.
- Private Supabase Storage bucket for uploaded slip images.
- Server-only integration with a Thai slip-verification provider. Never call the verification provider from browser code.
- PromptPay QR payload is generated on the server from the merchant's configured PromptPay receiving ID and the immutable invoice amount.
- Admin dashboard is protected by server-side role checks and database RLS.

## Customer journey
1. Customer signs up/signs in.
2. Customer selects an active plan.
3. Server creates an invoice with a random public code, amount in integer satang, expiry, and a server-generated PromptPay QR payload.
4. Customer opens the invoice payment page and uploads a JPEG, PNG, or WebP proof within a configured size limit.
5. Server validates MIME type and size, computes SHA-256, stores the file in a private bucket, and creates a proof record.
6. Server submits the proof to the configured slip-verification provider using server-side credentials.
7. Only a verified, matching transaction can mark the invoice paid. Amount, receiving account, transaction reference, and duplicate transaction checks must pass.
8. A successful payment creates/extends the customer's entitlement and triggers a notification.
9. Ambiguous, unavailable, or mismatched provider results remain pending/manual-review; never grant paid access based on upload or OCR alone.

## Suggested data model
- `profiles`: `user_id` (auth.users FK), display name, contact fields, created_at.
- `user_roles`: `user_id`, role (customer/admin); role changes restricted to trusted server/admin process.
- `plans`: `id`, code, name, description, price_satang, duration_days, active.
- `invoices`: `id`, public_code, customer_id, plan_id, amount_satang, currency, qr_payload, status (unpaid/pending/paid/void/expired), due_at, paid_at, created_at.
- `payment_proofs`: `id`, invoice_id, customer_id, storage_path, file_sha256, transferred_at, claimed_amount_satang, verify_status, provider, provider_transaction_id, verified_at, note, created_at.
- `entitlements`: `id`, customer_id, plan_id, starts_at, ends_at, status, source_invoice_id.
- `receipts`: `id`, invoice_id, receipt_no, issued_at, pdf_storage_path, document_type.
- `payment_events`: provider event/response identifiers, invoice_id, idempotency key, processing status, safe diagnostic metadata.
- `audit_logs`: actor_id, action, target_type, target_id, created_at, safe metadata.

Store money as integer satang (e.g. THB 99.00 = 9900), not floating-point values. Use unique constraints for invoice public codes, proof file hashes where appropriate, provider transaction IDs, and receipt numbers. A duplicate file hash is a warning/blocking signal, not proof that a transfer is genuine or fraudulent by itself.

## API outline
- `POST /api/billing/invoices` — authenticated customer; server loads plan price and creates invoice.
- `GET /api/billing/invoices/:publicCode` — customer-owned invoice view; expose only minimal public invoice details.
- `POST /api/billing/invoices/:id/proofs` — authenticated owner; validate and upload proof, then queue verification.
- `POST /api/webhooks/slip-provider` — verify provider signature and process idempotently if the provider supports callbacks.
- `GET /api/account/entitlement` — authenticated customer entitlement.
- `GET /api/admin/payments` — admin-only payment queue.
- `POST /api/admin/payments/:id/review` — admin-only manual decision with reason and audit record.

## Security requirements
- Enable RLS on every exposed table. Customer policies must enforce ownership, not merely authenticated status.
- Keep Supabase service-role/secret keys, PromptPay receiving ID configuration, and slip-provider API keys in server environment variables only.
- Use a private storage bucket and short-lived signed URLs; never publish slip images publicly.
- Validate file signatures as well as declared MIME type; cap file size; randomize storage names; do not trust client-supplied amount, user ID, plan price, or invoice status.
- Make payment verification and entitlement updates transactional/idempotent.
- Validate provider signatures, timestamps, transaction references, amount, and recipient account. Prevent replay and duplicate transaction acceptance.
- Keep admin authorization server-side; never trust editable user metadata for admin roles.
- Rate-limit invoice/proof endpoints and record security-relevant actions.
- Do not issue tax invoices automatically until merchant legal/tax details and document requirements have been confirmed.

## Delivery phases
1. **Foundation:** isolated branch, schema/RLS design, environment-variable contract, no production changes.
2. **Accounts and plans:** Supabase Auth, profile/roles, plan management, customer account page.
3. **Checkout:** invoice creation, PromptPay QR, invoice expiry, payment page.
4. **Proof and verification:** private upload, SHA-256 duplicate detection, provider adapter, retry/manual-review queue.
5. **Entitlements and admin:** activate/extend plan only after confirmed payment; admin queue and audit log.
6. **Notifications and receipts:** LINE OA/webhook/email after verified payment; receipt PDF after merchant details are configured.
7. **Testing and rollout:** test mode/sandbox, abuse and replay tests, staging deployment, then explicit production rollout.

## Decisions required before live payments
- Merchant PromptPay receiving ID (configure privately in Render/Supabase secrets; do not commit it).
- Plan names, prices, and access durations.
- Slip-verification provider and account/API credentials.
- Merchant receipt/tax invoice details, if tax documents are required.
- Notification channel (LINE OA, email, or webhook).

## Important limitation
A QR code and an uploaded image do not prove that money reached the merchant. Automatic approval must depend on a trusted bank/payment-provider verification result or a manual review fallback. Provider availability, pricing, supported banks, and verification guarantees must be checked before selecting the integration.
