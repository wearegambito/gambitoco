-- Leads: "requirements gathered" stage + follow-up cadence tracking.
--   nudges       how many follow-ups sent since they last replied (drives the cadence)
--   lost_reason  why a lead was lost: no_response | price | went_elsewhere | not_a_fit | timing | other
-- Defaults keep the lead-magnet insert path unchanged.

alter table public.leads drop constraint if exists leads_stage_check;
alter table public.leads add constraint leads_stage_check
  check (stage = any (array['new','replied','qualified','requirements_gathered','proposal_sent','won','lost']));

alter table public.leads add column if not exists nudges integer not null default 0;
alter table public.leads add column if not exists lost_reason text;
