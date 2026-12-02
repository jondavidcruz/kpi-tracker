-- ============================================================================
-- SUGGESTED INDEXES — Freedom Offers War Room (kpi-tracker)  ·  2026-11-23 cost/perf pass
-- ============================================================================
-- DO NOT run via `prisma migrate` — DIRECT_URL is unreachable from this environment,
-- so migrations silently fail (that caused prior prod outages). Run these BY HAND in the
-- Supabase SQL editor instead, ONE STATEMENT AT A TIME.
--
-- Every statement uses CREATE INDEX CONCURRENTLY (no table lock → safe on the live DB) and
-- IF NOT EXISTS (safe to re-run). CONCURRENTLY cannot run inside a transaction block, so run
-- each line on its own, not as a batch.
--
-- WHY THESE: the CRM read paths filter `"archivedAt" IS NULL` on almost every query, plus
-- pipeline/stage/assignedTo/vetStage — none of which are currently indexed on those columns.
-- Partial indexes (WHERE "archivedAt" IS NULL) stay small and match the exact predicate the
-- app uses, so they cut function CPU + query time (and therefore Fluid active-CPU cost).
-- These are ADDITIVE and change no data and no displayed numbers.
-- ----------------------------------------------------------------------------

-- CrmOpportunity: board + count + groupBy queries filter archivedAt null, pipeline, stage.
CREATE INDEX CONCURRENTLY IF NOT EXISTS crmopp_active_pipeline_stage
  ON "CrmOpportunity" ("pipeline", "stage") WHERE "archivedAt" IS NULL;

CREATE INDEX CONCURRENTLY IF NOT EXISTS crmopp_active_assignedto
  ON "CrmOpportunity" ("assignedTo") WHERE "archivedAt" IS NULL;

-- CrmContact: GHL sync + rep scoping walk active contacts by ghlId / assignedTo.
CREATE INDEX CONCURRENTLY IF NOT EXISTS crmcontact_active_ghlid
  ON "CrmContact" ("ghlId") WHERE "archivedAt" IS NULL;

-- CrmContact.phone: dedupe + phone-scrub lookups (currently full scans up to 40k rows).
CREATE INDEX CONCURRENTLY IF NOT EXISTS crmcontact_phone
  ON "CrmContact" ("phone");

-- MarketContact (vetted buyers): filtered by archivedAt null + vetStage; only category is indexed today.
CREATE INDEX CONCURRENTLY IF NOT EXISTS marketcontact_active_vetstage
  ON "MarketContact" ("vetStage") WHERE "archivedAt" IS NULL;

-- ----------------------------------------------------------------------------
-- AFTER RUNNING: to keep schema.prisma in sync (so a future `prisma db pull` / re-seed
-- doesn't look drifted), add matching @@index lines to the models — but do NOT let Prisma
-- try to CREATE them again. These partial indexes have no native Prisma syntax, so document
-- them here as the source of truth.
-- ============================================================================
