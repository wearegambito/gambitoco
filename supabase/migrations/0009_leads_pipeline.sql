-- Leads pipeline (admin CMS "Leads" tab).
-- The table was extended with pipeline columns earlier (stage, waiting_on,
-- next_follow_up_at, …). This migration adds the admin write path.
--
-- Public lead-magnet signups are unaffected: they insert through the
-- `deliver-lead-magnet` edge function with the service role, which bypasses
-- RLS. There is deliberately NO anon policy — the browser can't read or write.

-- Admin: full read/write (replaces the old select-only policy).
drop policy if exists "admin reads leads" on public.leads;
drop policy if exists "admin all leads" on public.leads;
create policy "admin all leads"
  on public.leads for all
  to authenticated
  using ((auth.jwt() ->> 'email') = 'armic@gambito.co.nz')
  with check ((auth.jwt() ->> 'email') = 'armic@gambito.co.nz');

-- Upsert target for imports. A partial index (WHERE handle IS NOT NULL) can't be
-- named by PostgREST's on_conflict, so use a plain unique index instead — it
-- behaves the same because NULL handles never collide with each other.
drop index if exists public.leads_source_handle_uniq;
create unique index if not exists leads_source_handle_key on public.leads (source, handle);
