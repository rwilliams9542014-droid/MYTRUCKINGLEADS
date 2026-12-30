BEGIN;
CREATE TABLE IF NOT EXISTS billing_install (
 singleton boolean PRIMARY KEY CHECK (singleton), installed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE billing_install ADD COLUMN IF NOT EXISTS recovered_through timestamptz;
INSERT INTO billing_install(singleton) VALUES(true) ON CONFLICT DO NOTHING;
CREATE TABLE IF NOT EXISTS billing_owner_binding (
 singleton boolean PRIMARY KEY CHECK (singleton), user_id bigint NOT NULL UNIQUE
);
ALTER TABLE subscription_consents ADD COLUMN IF NOT EXISTS proof jsonb;
ALTER TABLE users ADD COLUMN IF NOT EXISTS billing_verified_at timestamptz;
CREATE TABLE IF NOT EXISTS policy_archive(hash text PRIMARY KEY, document text NOT NULL, archived timestamptz DEFAULT now());
CREATE TABLE IF NOT EXISTS billing_quotes(id uuid PRIMARY KEY, details jsonb NOT NULL, expires timestamptz NOT NULL, used_at timestamptz);
CREATE TABLE IF NOT EXISTS billing_codes(email text PRIMARY KEY, digest text NOT NULL, expires timestamptz NOT NULL, attempts int DEFAULT 0);
CREATE TABLE IF NOT EXISTS evidence_log(
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, key text UNIQUE,
 account bigint, actor text, source text NOT NULL, kind text NOT NULL,
 occurred timestamptz NOT NULL DEFAULT now(), recorded timestamptz DEFAULT now(),
 customer text, sub text, invoice text, charge text, intent text, dispute text,
 facts jsonb NOT NULL DEFAULT '{}');
CREATE INDEX IF NOT EXISTS evidence_account ON evidence_log(account,occurred DESC,id DESC);
CREATE INDEX IF NOT EXISTS evidence_type ON evidence_log(kind,occurred DESC);
CREATE INDEX IF NOT EXISTS evidence_customer ON evidence_log(customer);
CREATE INDEX IF NOT EXISTS evidence_sub ON evidence_log(sub);
CREATE INDEX IF NOT EXISTS evidence_charge ON evidence_log(charge);
CREATE INDEX IF NOT EXISTS evidence_intent ON evidence_log(intent);
CREATE INDEX IF NOT EXISTS evidence_dispute ON evidence_log(dispute,occurred DESC);
CREATE INDEX IF NOT EXISTS evidence_invoice ON evidence_log(invoice);
CREATE INDEX IF NOT EXISTS evidence_number ON evidence_log((facts->>'number'));
CREATE TABLE IF NOT EXISTS evidence_jobs(
 key text PRIMARY KEY, account bigint, kind text, target text, due timestamptz,
 state text DEFAULT 'queued', attempts int DEFAULT 0, payload jsonb DEFAULT '{}',
 sent_at timestamptz, provider_id text);
CREATE INDEX IF NOT EXISTS evidence_due ON evidence_jobs(due) WHERE state IN ('queued','running');
CREATE TABLE IF NOT EXISTS evidence_holds(account bigint, reason text, PRIMARY KEY(account,reason));
CREATE TABLE IF NOT EXISTS billing_sessions(account bigint PRIMARY KEY, quote uuid, session text, expires timestamptz);
CREATE TABLE IF NOT EXISTS evidence_links(
 event_id bigint PRIMARY KEY REFERENCES evidence_log(id) ON DELETE CASCADE,
 account bigint NOT NULL, linked_at timestamptz DEFAULT now());
CREATE OR REPLACE VIEW evidence_records AS
 SELECT l.id,l.key,coalesce(l.account,m.account) AS account,l.actor,l.source,l.kind,l.occurred,l.recorded,
 l.customer,l.sub,l.invoice,l.charge,l.intent,l.dispute,l.facts
 FROM evidence_log l LEFT JOIN evidence_links m ON l.id=m.event_id;
CREATE OR REPLACE VIEW evidence_latest AS
 SELECT DISTINCT ON (facts->>'objectId') * FROM evidence_records
 WHERE facts ? 'objectId' ORDER BY facts->>'objectId',occurred DESC,
 CASE WHEN facts->>'status' IN ('won','lost','warning_closed','canceled','prevented') THEN 0 ELSE 1 END,id DESC;
CREATE OR REPLACE VIEW evidence_payments AS
 SELECT DISTINCT ON (charge) * FROM evidence_records WHERE charge IS NOT NULL
 AND kind IN ('charge.succeeded','import.charge','charge.updated','charge.refunded')
 AND facts->>'status'='succeeded' ORDER BY charge,occurred DESC,id DESC;
CREATE INDEX IF NOT EXISTS evidence_unlinked ON evidence_log(customer,sub) WHERE account IS NULL;
CREATE INDEX IF NOT EXISTS evidence_jobs_provider ON evidence_jobs(provider_id);
CREATE INDEX IF NOT EXISTS evidence_source_time ON evidence_log(source,occurred);
CREATE INDEX IF NOT EXISTS evidence_method ON evidence_log((facts->>'methodGroup')) WHERE facts ? 'methodGroup';
CREATE INDEX IF NOT EXISTS evidence_object ON evidence_log((facts->>'objectId'),occurred DESC,id DESC) WHERE facts ? 'objectId';
CREATE OR REPLACE FUNCTION guard_archived_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_TABLE_NAME='subscription_consents' THEN
   IF OLD.proof IS NULL THEN RETURN NEW; END IF;
   IF (to_jsonb(NEW)-ARRAY['checkout_session_id','stripe_customer_id','stripe_subscription_id','user_id']) =
      (to_jsonb(OLD)-ARRAY['checkout_session_id','stripe_customer_id','stripe_subscription_id','user_id'])
      AND (OLD.user_id=NEW.user_id OR NEW.user_id IS NULL)
      AND (OLD.checkout_session_id IS NULL OR OLD.checkout_session_id IS NOT DISTINCT FROM NEW.checkout_session_id)
      AND (OLD.stripe_customer_id IS NULL OR OLD.stripe_customer_id IS NOT DISTINCT FROM NEW.stripe_customer_id)
      AND (OLD.stripe_subscription_id IS NULL OR OLD.stripe_subscription_id IS NOT DISTINCT FROM NEW.stripe_subscription_id)
   THEN RETURN NEW; END IF;
 END IF;
 RAISE EXCEPTION 'Archived evidence cannot be edited';
END $$;
CREATE OR REPLACE TRIGGER immutable_log BEFORE UPDATE ON evidence_log FOR EACH ROW EXECUTE FUNCTION guard_archived_evidence();
CREATE OR REPLACE TRIGGER immutable_policy BEFORE UPDATE OR DELETE ON policy_archive FOR EACH ROW EXECUTE FUNCTION guard_archived_evidence();
CREATE OR REPLACE TRIGGER immutable_consent BEFORE UPDATE ON subscription_consents FOR EACH ROW EXECUTE FUNCTION guard_archived_evidence();
COMMIT;
