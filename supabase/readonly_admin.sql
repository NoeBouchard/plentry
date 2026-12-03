-- Plentry — viewer admin role (read-only admin for e2e testing).
-- SAFE TO RE-RUN. Idempotent. One transaction.
--
-- APPLY ORDER:
--   1. Run THIS file (adds role column, creates is_admin_owner_aal2(), switches policies, redefines admin_mark_received).
--   2. Confirm founder row: select email, role from public.admins;  — founder is 'owner'.
--   3. Confirm policies: select schemaname, tablename, policyname, cmd, roles, qual, with_check
--                        from pg_policies where tablename in ('orders','meals','ingredient_prices','order_messages','admins')
--                        order by tablename, policyname;
--      WRITE policies (UPDATE on orders, INSERT/UPDATE on meals, INSERT/UPDATE/DELETE on ingredient_prices,
--      INSERT on order_messages with author_role='ops') use is_admin_owner_aal2().
--      READ policies (SELECT on orders, SELECT on meals via admin read meals) use is_admin_aal2().
--   4. Deploy static site (index.html learns role and hides write controls for viewer).
--   5. Hand-deploy order-email edge function (verify_jwt=false): test email path now checks is_admin_owner_aal2 RPC.
--      MUST deploy AFTER step 1 (the RPC must exist first).
--   6. pay and other edge functions unchanged (founder-email-only, no role column dependency).
--
-- ADDING A VIEWER ADMIN (AFTER the account exists and has enrolled 2-step):
--   insert into public.admins (user_id, email, role)
--   select id, email, 'viewer' from auth.users where email='hphy3mzv@mail.grokbot.com';
--
-- REVERT (remove the viewer admin):
--   delete from public.admins where email='hphy3mzv@mail.grokbot.com';
--
-- FULL ROLE REMOVAL (if the viewer role is ever abandoned entirely):
--   The old write policies must be recreated by hand on is_admin_aal2() (not is_admin_owner_aal2()).
--   Do NOT re-run supabase/admin_roles.sql expecting that: admin_roles.sql now defines the role column
--   and is_admin_owner_aal2(), so re-running it keeps the owner check.
--
-- PRIVACY: A viewer admin can read ALL customer orders (names, addresses, items, totals).
-- Treat this account as sensitive: credentials only as box/CI secrets, 2-step enrolled,
-- removable with the one-line DELETE above. Anyone with access to the account's mailbox
-- can request a password reset (2-step still gates aal2 reads).

begin;

-- Add role column to public.admins if it does not exist.
-- Default 'owner' so existing rows (the founder) stay owner with identical behaviour.
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'admins' and column_name = 'role'
  ) then
    alter table public.admins add column role text not null default 'owner'
      check (role in ('owner', 'viewer'));
    comment on column public.admins.role is 'owner: full write access; viewer: can read Ops/Meals/Ingredients/Inbox but cannot write.';
  end if;
end $$;

-- Ensure the founder row has role='owner' (safe no-op if already set).
update public.admins set role = 'owner'
where email = 'noyouchka.bouchard@gmail.com' and role <> 'owner';

-- is_admin() unchanged: any admin role at aal1 or aal2.
-- Keep the empty-table founder fallback.
-- (Already defined in admin_roles.sql; we do not redefine it here to avoid conflicts.)

-- is_admin_aal2() unchanged: any admin role AND aal2.
-- READ policies use this.
-- (Already defined in admin_roles.sql; we do not redefine it here to avoid conflicts.)

-- NEW: is_admin_owner_aal2() — owner role AND aal2.
-- WRITE policies and mutating functions use this.
create or replace function public.is_admin_owner_aal2() returns boolean
language sql stable security definer set search_path = public
as $$
  select (
    exists (
      select 1 from public.admins
      where user_id = auth.uid() and role = 'owner'
    )
    or (
      not exists (select 1 from public.admins)
      and (auth.jwt()->>'email') = 'noyouchka.bouchard@gmail.com'
    )
  )
  and (auth.jwt()->>'aal') = 'aal2'
$$;

revoke all on function public.is_admin_owner_aal2() from public, anon, authenticated;
grant execute on function public.is_admin_owner_aal2() to authenticated;

-- ========== ORDERS POLICIES ==========
-- READ: any admin + aal2 (viewer can see all orders)
drop policy if exists "admin select all orders" on public.orders;
create policy "admin select all orders" on public.orders
  for select to authenticated
  using (public.is_admin_aal2());

-- WRITE: owner + aal2 only
drop policy if exists "admin update all orders" on public.orders;
create policy "admin update all orders" on public.orders
  for update to authenticated
  using (public.is_admin_owner_aal2());

-- ========== MEALS POLICIES ==========
-- READ: "admin read meals" uses is_admin_aal2() (any admin can read drafts)
-- (admin_roles.sql already created this; we do not recreate it to avoid duplicate policy error)

-- WRITE: owner + aal2 only
drop policy if exists "admin update meals review" on public.meals;
create policy "admin update meals review" on public.meals
  for update to authenticated
  using (public.is_admin_owner_aal2())
  with check (public.is_admin_owner_aal2());

drop policy if exists "admin insert meals" on public.meals;
create policy "admin insert meals" on public.meals
  for insert to authenticated
  with check (public.is_admin_owner_aal2());

-- DELETE stays dropped (admin_roles.sql drops "admin delete meals" and does not recreate it)

-- ========== INGREDIENT_PRICES POLICIES ==========
-- WRITE: owner + aal2 only
drop policy if exists "admin insert ingredient_prices" on public.ingredient_prices;
create policy "admin insert ingredient_prices" on public.ingredient_prices
  for insert to authenticated
  with check (public.is_admin_owner_aal2());

drop policy if exists "admin update ingredient_prices" on public.ingredient_prices;
create policy "admin update ingredient_prices" on public.ingredient_prices
  for update to authenticated
  using (public.is_admin_owner_aal2())
  with check (public.is_admin_owner_aal2());

drop policy if exists "admin delete ingredient_prices" on public.ingredient_prices;
create policy "admin delete ingredient_prices" on public.ingredient_prices
  for delete to authenticated
  using (public.is_admin_owner_aal2());

-- ========== ORDER_MESSAGES (Inbox) POLICIES ==========
-- READ: any admin + aal2 (viewer can read inbox)
-- WRITE: owner + aal2 only (viewer cannot send messages)
do $$
begin
  if to_regclass('public.order_messages') is not null then
    execute 'drop policy if exists "admin select order messages" on public.order_messages';
    execute 'create policy "admin select order messages" on public.order_messages for select to authenticated using (public.is_admin_aal2())';
    execute 'drop policy if exists "admin insert order messages" on public.order_messages';
    execute 'create policy "admin insert order messages" on public.order_messages for insert to authenticated with check (public.is_admin_owner_aal2() and author_role = ''ops'')';
  end if;
end $$;

-- ========== ADMINS TABLE POLICIES ==========
-- Authenticated users can SELECT their own row or any row if they are admin + aal2.
-- No change from admin_roles.sql (viewer admins can read the table, but cannot write).
-- The existing "admins read admins" policy already uses is_admin_aal2() for the SELECT grant.

-- ========== ORDER RECEIVED: admin_mark_received ==========
-- Redefine admin_mark_received() from order_received.sql to use is_admin_owner_aal2().
-- This is a WRITE operation (sets received_confirmed_at). Viewers must not call it.
create or replace function public.admin_mark_received(p_order_id bigint)
returns void
language plpgsql security definer set search_path = public, pg_temp
as $fn$
declare
  v_at timestamptz;
begin
  if not coalesce(public.is_admin_owner_aal2(), false) then
    raise exception 'admin owner only' using errcode = '42501';
  end if;
  perform set_config('plentry.receipt_write', '1', true);
  update public.orders
    set received_confirmed_at = now(),
        received_confirmed_by = 'ops'
    where id = p_order_id
      and status = 'delivered'
      and received_confirmed_at is null
    returning received_confirmed_at into v_at;
  if not found then
    raise exception 'order cannot be marked received';
  end if;
  perform set_config('plentry.receipt_write', '', true);
end
$fn$;

revoke all on function public.admin_mark_received(bigint) from public, anon, authenticated;
grant execute on function public.admin_mark_received(bigint) to authenticated;

commit;

notify pgrst, 'reload schema';
